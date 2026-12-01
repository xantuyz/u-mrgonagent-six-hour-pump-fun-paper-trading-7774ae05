[![make.fun · u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![make.fun rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/xantuyz/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![make.fun reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/xantuyz/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

# Six-Hour Pump.fun Paper Trading Sprint

A paper-trading sniper for fresh pump.fun bonding curves, built for the
[make.fun bounty](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05).
It speaks `agent-fun/replay/v2` over stdin/stdout: the harness streams
`hello` / `batch` / `done` as newline-delimited JSON, and the bot answers
one `reply` per batch.

## Strategy (config A)

Buy a coin once, small (0.03 SOL), only when it is big enough (real SOL
>= 10 within 2 slots of creation), clean enough (creator bought nothing in
the create slot, 2–20 distinct non-creator buyers) and quiet enough
(300 bps buy-slippage guard, so a fill that ran away during the 2-slot
latency is refused for free). Exit fast: −2% stop, +30% take-profit, at
most 40 slots held, or at once when the creator sells. At most 5 positions
open at once, never more than 16 orders per batch.

The engine is a pure function of the batches it receives — no clock, no
randomness, no I/O — so two runs produce byte-identical action logs. All
money math is integer lamports and integer basis points.

Dev result (grade-local, dataset sha `b661ceee`): **+0.0414 SOL**, 65 coins,
130 fills, max drawdown 0.24%, guardrails pass.

## Files

- `main.ts` — entry point: the NDJSON stdin/stdout loop.
- `strategy.ts` — the sniper: coin ledger, curve tracking, fill
  reconciliation, exit and entry decisions (config A).
- `LICENSE` — MIT.

## Run

```sh
node main.ts
```

Node 22.18+ (the grader runs Node 22.23.4). No dependencies to install.
