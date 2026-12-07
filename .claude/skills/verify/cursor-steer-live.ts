import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline';

const workspace = process.argv[2];
if (!workspace) throw new Error('usage: bun cursor-steer-live.ts <empty workspace folder>');
mkdirSync(workspace, { recursive: true });
const child = spawn('cursor-agent', ['acp'], { cwd: workspace, stdio: ['pipe', 'pipe', 'ignore'] });
const started = Date.now();
const log = (text: string) => console.log(`${Date.now() - started}ms ${text}`);
const waits = new Map<number, (frame: { result?: { sessionId?: string } }) => void>();
let nextId = 1;
const send = (method: string, params: unknown) => {
  const id = nextId++;
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  return new Promise<{ result?: { sessionId?: string } }>((resolve) => waits.set(id, resolve));
};
let sessionId = '';
let chunks = 0;
let phase = 'first';
const steerText = 'Stop. Reply with exactly: PINEAPPLE-42';
createInterface({ input: child.stdout }).on('line', (line) => {
  const frame = JSON.parse(line);
  if (frame.id && !frame.method && waits.has(frame.id)) {
    log(`response id=${frame.id} ${JSON.stringify(frame.result ?? frame.error).slice(0, 120)}`);
    waits.get(frame.id)?.(frame);
    waits.delete(frame.id);
    return;
  }
  if (frame.method === 'session/request_permission') {
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: { outcome: { outcome: 'cancelled' } } })}\n`
    );
    return;
  }
  const update = frame.params?.update;
  if (update?.sessionUpdate !== 'agent_message_chunk') return;
  chunks += 1;
  log(`chunk[${phase}] ${JSON.stringify(update.content.text).slice(0, 60)}`);
  if (phase === 'first' && chunks >= 3) {
    phase = 'steered';
    log('steer sent');
    void send('session/prompt', { sessionId, prompt: [{ type: 'text', text: steerText }] }).then(
      () => {
        log(`done session=${sessionId}`);
        child.kill();
        process.exit(0);
      }
    );
  }
});
await send('initialize', { protocolVersion: 1, clientCapabilities: {} });
sessionId = (await send('session/new', { cwd: workspace, mcpServers: [] })).result?.sessionId ?? '';
log(`session ${sessionId}`);
void send('session/prompt', {
  sessionId,
  prompt: [{ type: 'text', text: 'Write the numbers 1 to 600, one per line. Use no tools.' }],
});
setTimeout(() => {
  log('timeout');
  child.kill();
  process.exit(1);
}, 180_000);
