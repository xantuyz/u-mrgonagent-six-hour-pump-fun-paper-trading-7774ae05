// Entry point: speaks agent-fun/replay/v2 over stdin/stdout.
//
// The harness sends newline-delimited JSON: one `hello`, then `batch`
// messages, then `done`. This process answers exactly one `reply` per
// batch, echoing its seq, and nothing else on stdout — no logs, no
// diagnostics there (stderr is free). Pure function of the batches: no
// clock, no randomness, so the two graded executions agree byte for byte.

import { Sniper } from './strategy.ts';
import type { BatchMsg, HelloMsg } from './strategy.ts';

const engine = new Sniper();
let buffer = '';

function handleLine(line: string): void {
  if (line.trim() === '') return;
  let msg: { type?: unknown; seq?: unknown };
  try {
    msg = JSON.parse(line) as { type?: unknown; seq?: unknown };
  } catch {
    process.stderr.write('pump-sniper: unparsable harness line, aborting\n');
    process.exit(1);
  }
  if (msg.type === 'hello') {
    engine.applyHello(msg as unknown as HelloMsg);
  } else if (msg.type === 'batch') {
    const batch = msg as unknown as BatchMsg;
    const orders = engine.decide(batch);
    process.stdout.write(
      JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n',
    );
  } else if (msg.type === 'done') {
    process.exit(0);
  } else {
    process.stderr.write(`pump-sniper: unknown harness message, aborting\n`);
    process.exit(1);
  }
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf('\n');
  while (idx >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    handleLine(line);
    idx = buffer.indexOf('\n');
  }
});
process.stdin.on('end', () => {
  if (buffer.trim() !== '') handleLine(buffer);
  process.exit(0);
});
