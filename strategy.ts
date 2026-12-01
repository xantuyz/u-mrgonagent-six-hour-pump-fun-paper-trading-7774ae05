// Six-hour pump.fun paper-trading sniper.
//
// Design (measured on the dev window, 2-3 Nov 2026, dataset sha b661ceee):
// - The 2-slot decision-to-fill latency is the whole game. A bot that
//   decides on one slot and fills two slots later buys the top of any spike
//   it chased. Two defences: a tight buy slippage (300 bps — a refused buy
//   costs nothing, so tight slippage is a free filter that only admits the
//   bot when the price did NOT run away during the latency window), and
//   buying only big, fast curves (per-slot price move shrinks as the real
//   SOL reserve grows, so real SOL >= 10 at entry is the strongest filter).
// - Creator hygiene: coins whose creator bought anything in the create slot
//   score far worse, so require zero creator buys; exit at once if the
//   creator sells while a position is held.
// - Only the first 2 slots after creation work. The median coin peaks about
//   7 slots after creation and then reverts, so the exit is tight: -2%
//   stop, +30% take-profit, at most 40 slots held. Letting winners run
//   does not pay here (wider stops and higher targets all score worse).
// - Fee drag is the floor: the curve charges 1.25% per side and every order
//   pays 105k lamports, so orders are never split and the stake is small
//   (0.03 SOL per coin, one buy per coin, at most 5 open at once).
//
// Shipped config (config A): dev +0.0414 SOL on grade-local, 65 coins, 130
// fills, max drawdown 0.24%. The profit is spread across many coins, not
// one lucky coin, and the parameters sit in the flat, robust region of the
// sweep rather than on a sharp dev peak — the final window is new data.
//
// The engine is a pure function of the batches the harness sends: no clock,
// no randomness, no I/O, so the two graded executions produce
// byte-identical action logs. All money math is integer lamports and integer
// basis points; no floats anywhere.

export interface HelloMsg {
  type: 'hello';
  protocol: string;
  seed: string;
  universe: {
    program: string;
    quote: string;
    mayhem: string;
    exclude_cashback: boolean;
    sample: { hash: string; modulus: number; residue: number };
  };
  capital: { lamports: string };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
    shorts: boolean;
    leverage: boolean;
  };
  latency_slots: number;
  fees: {
    protocol_bps_fallback: number;
    creator_bps_fallback: number;
    base_fee_lamports: string;
    priority_fee_lamports: string;
    failed_tx_bps: number;
  };
}

export interface CreateEv {
  event: 'CreateEvent';
  mint: string;
  creator: string;
  virtual_sol_reserves: string;
  virtual_token_reserves: string;
  real_token_reserves: string;
  slot: number;
}

export interface TradeEv {
  event: 'TradeEvent';
  mint: string;
  sol_amount: string;
  token_amount: string;
  is_buy: boolean;
  user: string;
  virtual_sol_reserves: string;
  virtual_token_reserves: string;
  real_sol_reserves: string;
  real_token_reserves: string;
  slot: number;
}

export interface CompleteEv {
  event: 'CompleteEvent';
  mint: string;
  slot: number;
}

export type HarnessEvent = CreateEv | TradeEv | CompleteEv;

export interface Mark {
  mint: string;
  slot: number;
  virtual_token_reserves: string;
  virtual_quote_reserves: string;
  real_token_reserves: string;
  real_quote_reserves: string;
}

export interface Fill {
  client_id: string;
  mint: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: string;
  token_amount: string;
  fee_lamports: string;
  tx_fee_lamports: string;
  fee_fallback: boolean;
}

export interface Position {
  mint: string;
  token_amount: string;
  cost_lamports: string;
}

export interface BatchMsg {
  type: 'batch';
  seq: number;
  slot: number;
  events: HarnessEvent[];
  marks: Mark[];
  fills: Fill[];
  account: { cash_lamports: string; positions: Position[] };
}

export type Order =
  | {
      side: 'buy';
      client_id: string;
      mint: string;
      quote_lamports: string;
      max_slippage_bps: number;
    }
  | {
      side: 'sell';
      client_id: string;
      mint: string;
      token_amount: string;
      max_slippage_bps: number;
    };

const BPS = 10_000n;
/** Curve fee per side: 95 bps protocol + 30 bps creator fallback. */
const CURVE_FEE_BPS = 125n;

/** Config A: the robust region of the sweep (see header). */
export const CONFIG = {
  /** Buy once the curve holds at least this much real SOL. */
  minRealSol: 10_000_000_000n,
  /** Never buy a curve holding more real SOL than this. */
  maxRealSol: 1_000_000_000_000n,
  /** Skip when the price is already above create price * this (bps). */
  maxMultBps: 2_000_000n,
  /** Entry window: slots since CreateEvent, inclusive. */
  minAge: 0,
  maxAge: 2,
  /** Creator buys in the create slot above this (lamports) disqualify. */
  maxDevBuy: 0n,
  /** Distinct non-creator buyers seen before entry: at least / at most. */
  minBuyers: 2,
  maxBuyers: 20,
  /** Lookback (slots) for the entry-flow ranking signal. */
  flowWindow: 10,
  /** Lamports into one coin (a single buy; no adds, no splits). */
  stake: 30_000_000n,
  /** Smallest single buy worth paying the tx fee for. */
  minBuy: 5_000_000n,
  /** Slippage allowed on buys (bps). */
  buySlipBps: 300,
  /** Exit when value falls to cost * (1 - stopBps/10000). */
  stopBps: 200n,
  /** Exit the whole position at cost * (1 + takeProfitBps/10000); 0 = off. */
  takeProfitBps: 3000n,
  /** Exit after holding this many slots regardless. */
  maxHold: 40,
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldown: 300,
  /** Most entries per coin over the run. */
  maxEntries: 1,
  /** Most positions open at once (the harness cap is 5). */
  maxOpen: 5,
  /** Exit at once when the creator sells while a position is held. */
  exitOnDevSell: true,
};

interface Coin {
  mint: string;
  born: number;
  creator: string;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  buyers: Set<string>;
  devSold: boolean;
  done: boolean;
  entries: number;
  lastExit: number;
  tape: { slot: number; buy: boolean; sol: bigint }[];
}

interface Curve {
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
  done: boolean;
}

interface Trade {
  opened: number;
  fees: bigint;
  peak: bigint;
  peakStale: boolean;
  devSoldAtOpen: boolean;
}

/** What selling `tokens` against (vq, vt) pays after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  const fee = (gross * CURVE_FEE_BPS + BPS - 1n) / BPS;
  return gross - fee;
}

/** Gain of a position in bps of its basis (negative when underwater). */
function gainBps(value: bigint, basis: bigint): bigint {
  if (basis <= 0n) return 0n;
  return ((value - basis) * BPS) / basis;
}

export class Sniper {
  private hello: HelloMsg | null = null;
  private txFee = 105_000n;
  private cash = 0n;
  private positions = new Map<string, { tokens: bigint; cost: bigint }>();
  private curves = new Map<string, Curve>();
  private ledger = new Map<string, Coin>();
  private trades = new Map<string, Trade>();
  /** Mints with a sell order in flight. */
  private exiting = new Set<string>();
  /** Orders sent but not yet answered by a fill. */
  private pending = new Map<string, Order>();
  private nextId = 1;

  applyHello(hello: HelloMsg): void {
    this.hello = hello;
    this.txFee =
      BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports);
  }

  private coinFor(mint: string): Coin {
    let coin = this.ledger.get(mint);
    if (coin === undefined) {
      coin = {
        mint,
        born: -1,
        creator: '',
        vq0: 0n,
        vt0: 1n,
        devBuy: 0n,
        buyers: new Set(),
        devSold: false,
        done: false,
        entries: 0,
        lastExit: -1_000_000_000,
        tape: [],
      };
      this.ledger.set(mint, coin);
    }
    return coin;
  }

  private curveFor(mint: string): Curve {
    let curve = this.curves.get(mint);
    if (curve === undefined) {
      curve = { vq: 0n, vt: 1n, rq: 0n, rt: 0n, done: false };
      this.curves.set(mint, curve);
    }
    return curve;
  }

  private busy(mint: string): boolean {
    for (const order of this.pending.values()) {
      if (order.mint === mint) return true;
    }
    return false;
  }

  /** Cash not already spoken for by in-flight orders. */
  private freeCash(): bigint {
    let reserved = 0n;
    for (const order of this.pending.values()) {
      reserved += this.txFee;
      if (order.side === 'buy') reserved += BigInt(order.quote_lamports);
    }
    const free = this.cash - reserved;
    return free > 0n ? free : 0n;
  }

  /** Largest buy the harness allows on this curve (bps of real reserve). */
  private maxBuy(mint: string): bigint {
    if (this.hello === null) return 0n;
    const curve = this.curves.get(mint);
    if (curve === undefined) return 0n;
    return (
      (curve.rq * BigInt(this.hello.caps.max_order_bps_of_real_reserve)) / BPS
    );
  }

  /** Buy/sell SOL volume over the last `span` slots (prunes stale ticks). */
  private windowFlow(
    coin: Coin,
    slot: number,
    span: number,
  ): { buy: bigint; sell: bigint } {
    const cutoff = slot - span;
    let stale = 0;
    while (stale < coin.tape.length && coin.tape[stale]!.slot <= cutoff) stale++;
    if (stale > 0) coin.tape.splice(0, stale);
    let buy = 0n;
    let sell = 0n;
    for (const tick of coin.tape) {
      if (tick.buy) buy += tick.sol;
      else sell += tick.sol;
    }
    return { buy, sell };
  }

  private ingest(batch: BatchMsg): void {
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        const coin = this.coinFor(event.mint);
        coin.born = event.slot;
        coin.creator = event.creator;
        coin.vq0 = BigInt(event.virtual_sol_reserves);
        coin.vt0 = BigInt(event.virtual_token_reserves);
        const curve = this.curveFor(event.mint);
        curve.vq = BigInt(event.virtual_sol_reserves);
        curve.vt = BigInt(event.virtual_token_reserves);
        curve.rt = BigInt(event.real_token_reserves);
      } else if (event.event === 'TradeEvent') {
        const coin = this.coinFor(event.mint);
        const sol = BigInt(event.sol_amount);
        coin.tape.push({ slot: event.slot, buy: event.is_buy, sol });
        if (coin.tape.length > 200) {
          coin.tape.splice(0, coin.tape.length - 200);
        }
        const fromCreator = event.user === coin.creator;
        if (event.is_buy) {
          if (fromCreator && event.slot === coin.born) coin.devBuy += sol;
          else if (!fromCreator) coin.buyers.add(event.user);
        } else if (fromCreator) {
          coin.devSold = true;
        }
        const curve = this.curveFor(event.mint);
        curve.vq = BigInt(event.virtual_sol_reserves);
        curve.vt = BigInt(event.virtual_token_reserves);
        curve.rq = BigInt(event.real_sol_reserves);
        curve.rt = BigInt(event.real_token_reserves);
      } else {
        const coin = this.coinFor(event.mint);
        coin.done = true;
        this.curveFor(event.mint).done = true;
      }
    }
  }

  private reconcile(batch: BatchMsg): void {
    for (const fill of batch.fills) {
      if (fill.client_id.startsWith('_')) {
        // A harness close (complete / flatten / writeoff): position is gone.
        this.trades.delete(fill.mint);
        this.exiting.delete(fill.mint);
        continue;
      }
      this.pending.delete(fill.client_id);
      if (fill.status === 'filled' && fill.side === 'buy') {
        const coin = this.ledger.get(fill.mint);
        if (coin !== undefined) coin.entries += 1;
        if (!this.trades.has(fill.mint)) {
          this.trades.set(fill.mint, {
            opened: fill.slot,
            fees: BigInt(fill.tx_fee_lamports),
            peak: 0n,
            peakStale: true,
            devSoldAtOpen: coin?.devSold ?? false,
          });
        } else {
          const trade = this.trades.get(fill.mint)!;
          trade.fees += BigInt(fill.tx_fee_lamports);
        }
      } else if (fill.status === 'filled' && fill.side === 'sell') {
        if (!this.positions.has(fill.mint)) {
          this.trades.delete(fill.mint);
          this.exiting.delete(fill.mint);
          const coin = this.ledger.get(fill.mint);
          if (coin !== undefined) coin.lastExit = batch.slot;
        } else {
          // Partial sale filled: re-base the peak on what remains.
          const trade = this.trades.get(fill.mint);
          if (trade !== undefined) trade.peakStale = true;
          this.exiting.delete(fill.mint);
        }
      } else if (fill.status === 'rejected' || fill.status === 'failed') {
        // Nothing moved: the exit decision may be retried next batch.
        this.exiting.delete(fill.mint);
        if (fill.status === 'failed') {
          const trade = this.trades.get(fill.mint);
          if (trade !== undefined) trade.fees += BigInt(fill.tx_fee_lamports);
        }
      }
    }
    // Drop trade records whose position vanished without a pending order.
    for (const mint of [...this.trades.keys()]) {
      if (!this.positions.has(mint) && !this.busy(mint)) {
        this.trades.delete(mint);
      }
    }
  }

  /** Decide this batch's orders. Exits first, then entries, mint order for determinism. */
  decide(batch: BatchMsg): Order[] {
    if (this.hello === null) return [];
    const slot = batch.slot;
    const cfg = CONFIG;
    const caps = this.hello.caps;

    // The account snapshot is authoritative for cash and positions.
    this.cash = BigInt(batch.account.cash_lamports);
    this.positions = new Map(
      batch.account.positions.map((p) => [
        p.mint,
        { tokens: BigInt(p.token_amount), cost: BigInt(p.cost_lamports) },
      ]),
    );
    for (const mark of batch.marks) {
      const curve = this.curveFor(mark.mint);
      curve.vq = BigInt(mark.virtual_quote_reserves);
      curve.vt = BigInt(mark.virtual_token_reserves);
      curve.rq = BigInt(mark.real_quote_reserves);
      curve.rt = BigInt(mark.real_token_reserves);
    }
    this.ingest(batch);
    this.reconcile(batch);

    const orders: Order[] = [];
    const nextClientId = (): string => `o${this.nextId++}`;

    // 1. Exits, in mint order.
    for (const mint of [...this.trades.keys()].sort()) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (this.exiting.has(mint)) continue;
      const pos = this.positions.get(mint);
      if (pos === undefined) continue;
      const trade = this.trades.get(mint)!;
      const coin = this.ledger.get(mint);
      const curve = this.curves.get(mint);
      if (curve === undefined || curve.done) continue;
      const value = sellValue(pos.tokens, curve.vq, curve.vt) - this.txFee;
      const basis = pos.cost + trade.fees;
      if (basis <= 0n) continue;
      if (trade.peakStale) {
        trade.peak = value;
        trade.peakStale = false;
      } else if (value > trade.peak) {
        trade.peak = value;
      }
      const gain = gainBps(value, basis);
      const held = slot - trade.opened;
      const mustExit =
        gain <= -cfg.stopBps ||
        (cfg.takeProfitBps > 0n && gain >= cfg.takeProfitBps) ||
        held >= cfg.maxHold ||
        (cfg.exitOnDevSell &&
          (coin?.devSold ?? false) &&
          !trade.devSoldAtOpen);
      if (!mustExit) continue;
      if (this.busy(mint)) continue;
      const order: Order = {
        side: 'sell',
        client_id: nextClientId(),
        mint,
        token_amount: pos.tokens.toString(),
        max_slippage_bps: 10_000,
      };
      orders.push(order);
      this.pending.set(order.client_id, order);
      this.exiting.add(mint);
    }

    // 2. Entries: rank every eligible coin (lowest entry multiple first,
    // then highest recent net flow, most unique buyers, mint
    // lexicographically) and buy in that order while slots and cash allow.
    let free = this.freeCash() - this.txFee * BigInt(orders.length);
    let openCount = this.positions.size;
    const maxOpen = Math.min(cfg.maxOpen, caps.max_open_positions);
    interface Candidate {
      coin: Coin;
      multBps: bigint;
      netFlow: bigint;
      amount: bigint;
    }
    const candidates: Candidate[] = [];
    for (const coin of this.ledger.values()) {
      if (coin.done || coin.born < 0) continue;
      if (this.trades.has(coin.mint)) continue;
      if (this.exiting.has(coin.mint) || this.busy(coin.mint)) continue;
      const age = slot - coin.born;
      if (age < cfg.minAge || age > cfg.maxAge) {
        if (age > cfg.maxAge) coin.done = true;
        continue;
      }
      if (coin.entries >= cfg.maxEntries) continue;
      if (slot - coin.lastExit < cfg.cooldown) continue;
      const curve = this.curves.get(coin.mint);
      if (curve === undefined || curve.done) continue;
      if (curve.rq < cfg.minRealSol || curve.rq > cfg.maxRealSol) continue;
      if (coin.vq0 <= 0n || coin.vt0 <= 0n) continue;
      const multBps = (curve.vq * coin.vt0 * BPS) / (curve.vt * coin.vq0);
      if (multBps > cfg.maxMultBps) continue;
      if (coin.devSold) continue;
      if (coin.devBuy > cfg.maxDevBuy) continue;
      if (coin.buyers.size < cfg.minBuyers || coin.buyers.size > cfg.maxBuyers) {
        continue;
      }
      const flow = this.windowFlow(coin, slot, cfg.flowWindow);
      let amount = cfg.stake;
      const sizeCap = (this.maxBuy(coin.mint) * 97n) / 100n;
      if (amount > sizeCap) amount = sizeCap;
      if (amount < cfg.minBuy) continue;
      candidates.push({
        coin,
        multBps,
        netFlow: flow.buy - flow.sell,
        amount,
      });
    }
    candidates.sort((a, b) => {
      if (a.multBps !== b.multBps) return a.multBps < b.multBps ? -1 : 1;
      if (a.netFlow !== b.netFlow) return a.netFlow < b.netFlow ? 1 : -1;
      if (a.coin.buyers.size !== b.coin.buyers.size) {
        return b.coin.buyers.size - a.coin.buyers.size;
      }
      return a.coin.mint < b.coin.mint ? -1 : a.coin.mint > b.coin.mint ? 1 : 0;
    });
    for (const candidate of candidates) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (openCount >= maxOpen) break;
      if (free < candidate.amount + this.txFee) continue;
      const order: Order = {
        side: 'buy',
        client_id: nextClientId(),
        mint: candidate.coin.mint,
        quote_lamports: candidate.amount.toString(),
        max_slippage_bps: cfg.buySlipBps,
      };
      orders.push(order);
      this.pending.set(order.client_id, order);
      free -= candidate.amount + this.txFee;
      openCount += 1;
    }
    return orders;
  }
}
