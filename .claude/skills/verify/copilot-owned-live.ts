import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  COPILOT_CLI_VERSION,
  openCopilotWorker,
} from '../../../packages/daemon/src/lib/drivers/copilot-worker.ts';
import { resolveCopilotRuntime } from '../../../packages/daemon/src/lib/providers/anthropic-copilot/copilot-cli-resolver.ts';

const [flag, model, evidence, expected = COPILOT_CLI_VERSION] = process.argv.slice(2);
assert.equal(flag, '--attended', 'This check runs a real Copilot turn; pass --attended.');
assert(
  model && evidence?.startsWith('/'),
  'Usage: --attended MODEL /absolute/evidence [RUNTIME_VERSION]'
);
mkdirSync(evidence, { recursive: true });
const { path: cliPath, source } = await resolveCopilotRuntime(process.env);
const root = mkdtempSync(join(tmpdir(), 'hn-copilot-live-'));
const cwd = join(root, 'work');
mkdirSync(cwd);
const proof: Record<string, unknown> = { runtimeSource: source, expectedRuntime: expected, model };
const finish = (code: number) => {
  writeFileSync(join(evidence, 'copilot-owned-live.json'), JSON.stringify(proof, null, 2));
  console.log(JSON.stringify(proof, null, 2));
  console.log(code === 0 ? 'PASS' : 'FAIL');
  process.exit(code);
};
let worker: Awaited<ReturnType<typeof openCopilotWorker>>;
try {
  worker = await openCopilotWorker({
    cliPath,
    expectedVersion: expected,
    sessionId: randomUUID(),
    cwd,
    stateDirectory: join(root, 'state'),
    model,
    env: process.env,
    timeoutMs: 30_000,
  });
} catch (error) {
  proof.open = { error: error instanceof Error ? error.message : String(error) };
  finish(1);
}
try {
  const receipt = await worker!.submit('Reply with the single word pong. Do not use tools.');
  await Promise.race([worker!.terminal, new Promise((resolve) => setTimeout(resolve, 120_000))]);
  const snapshot = await worker!.snapshot();
  const input = snapshot.inputs[receipt.inputId];
  proof.turn = {
    status: snapshot.status,
    outcome: input?.outcome,
    replyAvailability: input?.replyAvailability,
    reply: input?.replyReport.slice(0, 80),
  };
  const passed =
    snapshot.status === 'done' && input?.outcome === 'done' && /pong/i.test(input.replyReport);
  await worker!.close();
  finish(passed ? 0 : 1);
} catch (error) {
  proof.turn = { error: error instanceof Error ? error.message : String(error) };
  await worker!.close().catch(() => {});
  finish(1);
}
