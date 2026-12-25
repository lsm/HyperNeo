import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import type { Result, WorkStarted } from '../../../packages/daemon/src/lib/drivers/types.ts';

const repo = resolve(import.meta.dir, '../../..');
const run = resolve(process.argv.at(-1)!);
const engine = process.env.VERIFY_CLAUDE!;
assert(engine?.startsWith('/'), 'VERIFY_CLAUDE must be the installed claude executable');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));

const home = join(run, 'home');
const scope = join(home, 'Library/Application Support/Claude/claude-code-sessions/synthetic/account');
const evidence = join(run, 'evidence');
const workspace = join(run, 'workspace');
for (const dir of [evidence, workspace, scope, join(home, '.claude'), join(run, 'bin')]) mkdirSync(dir, { recursive: true });
writeFileSync(join(home, '.claude/settings.json'), JSON.stringify({ apiKeyHelper: 'printf synthetic-loopback-only' }));
const git = (...args: string[]) => {
  const ran = Bun.spawnSync(['git', '-C', workspace, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args]);
  assert.equal(ran.exitCode, 0, ran.stderr.toString());
  return ran.stdout.toString();
};
git('init', '--quiet');
git('commit', '--quiet', '--allow-empty', '-m', 'start');

type Block = { type: string; text?: string };
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    if (request.url.includes('count_tokens')) return Response.json({ input_tokens: 100 });
    const body = (await request.json()) as { model?: string; messages?: { role: string; content: string | Block[] }[] };
    const last = body.messages?.findLast((message) => message.role === 'user')?.content;
    const blocks = typeof last === 'string' ? [{ type: 'text', text: last }] : (last ?? []);
    const file = blocks.some((block) => block.type === 'tool_result') ? undefined : blocks.map((block) => block.text ?? '').join('\n').match(/TOUCH\[([^\]]+)\]/)?.[1];
    const usage = { input_tokens: 10, output_tokens: 10 };
    const events = [
      ['message_start', { type: 'message_start', message: { id: `msg_${crypto.randomUUID()}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: file ? { type: 'tool_use', id: `toolu_${crypto.randomUUID().replaceAll('-', '')}`, name: 'Write', input: {} } : { type: 'text', text: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: file ? { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: file, content: 'written' }) } : { type: 'text_delta', text: 'ready' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: file ? 'tool_use' : 'end_turn', stop_sequence: null }, usage }],
      ['message_stop', { type: 'message_stop' }],
    ];
    return new Response(events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  },
});
assert.notEqual(server.port, 8399);
const shim = (name: string, body: string) => writeFileSync(join(run, 'bin', name), body, { mode: 0o700 });
shim('claude', `#!/bin/sh
[ "$1" = agents ] && { echo '[]'; exit 0; }
export ANTHROPIC_BASE_URL=http://127.0.0.1:${server.port} CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
exec ${JSON.stringify(engine)} "$@"
`);
shim('script', `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const id = process.argv.at(-1);
const cwd = process.cwd();
const transcript = join(${JSON.stringify(home)}, '.claude/projects', cwd.replace(/[/.]/g, '-'), id + '.jsonl');
const model = readFileSync(transcript, 'utf8').trim().split('\\n').map(line => JSON.parse(line)).find(row => row.type === 'assistant').message.model;
const permissionMode = readFileSync(join(${JSON.stringify(home)}, '.claude/projects', cwd.replace(/[/.]/g, '-'), id + '.jsonl'), 'utf8').match(/"permissionMode":"(\\w+)"/)[1];
writeFileSync(join(${JSON.stringify(scope)}, 'local_' + id + '.json'), JSON.stringify({ sessionId: 'local_' + id, cliSessionId: id, cwd, originCwd: cwd.split('/.claude/worktrees/')[0], title: 'TEST edit worker', lastActivityAt: Date.now(), isArchived: false, permissionMode, model, fromCliTranscript: true }));
`);
for (const name of ['gh', 'open', 'ps']) shim(name, '#!/bin/sh\nexit 1\n');

const { createDaemonApp } = await import(join(repo, 'packages/daemon/src/app.ts'));
const { getConfig } = await import(join(repo, 'packages/daemon/src/config.ts'));
const { createLocalSocket } = await import(join(repo, 'packages/daemon/src/lib/pairing/local-credential.ts'));
const app = await createDaemonApp({ config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), verbose: false });
const observed: Record<string, unknown> = {};
let ws: WebSocket | undefined;
try {
  assert.notEqual(app.server.port, 8399);
  const socket = createLocalSocket(`ws://127.0.0.1:${app.server.port}/ws`) as WebSocket;
  ws = socket;
  await new Promise<void>((done, fail) => { socket.onopen = () => done(); socket.onerror = () => fail(new Error('connection failed')); });
  const rpc = <T>(name: string, input: unknown) => new Promise<T>((done, fail) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => fail(new Error(`${name} timed out`)), 150_000);
    const receive = (event: MessageEvent) => {
      const reply = JSON.parse(String(event.data));
      if (reply.id !== id && reply.requestId !== id) return;
      clearTimeout(timer);
      socket.removeEventListener('message', receive);
      if (reply.error) fail(new Error(JSON.stringify(reply.error)));
      else done(reply.data);
    };
    socket.addEventListener('message', receive);
    socket.send(JSON.stringify({ id, type: 'REQ', sessionId: 'global', method: 'operation.invoke', data: { name, input }, timestamp: new Date().toISOString(), version: '1.0.0' }));
  });
  const caller = 'synthetic-edit-origin';
  const now = new Date().toISOString();
  await app.db.createSession({ id: caller, title: caller, workspacePath: workspace, createdAt: now, lastActiveAt: now, status: 'active', config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  const from = `session:${caller}`;
  const start = (model: string) => rpc<Result<WorkStarted>>('work.start', { adapter: 'claude-desktop', from, place: { machine: hostname(), folder: workspace, name: 'Synthetic project' }, title: 'TEST edit worker', model, effort: 'low', message: 'FIRST_TASK' });
  const worker = async (model: string) => {
    const started = await start(model);
    if (!started.ok) return { refused: started.reason, detail: started.detail };
    const id = started.value.ref.id.slice('local_'.length);
    const worktree = join(workspace, '.claude/worktrees', `neo-${id.slice(0, 8)}`);
    assert(existsSync(worktree), 'The worker did not get a worktree');
    const { permissionMode } = JSON.parse(readFileSync(join(scope, `local_${id}.json`), 'utf8')) as { permissionMode: string };
    const file = join(worktree, 'inside.txt');
    const child = Bun.spawn(['claude', '-p', '--resume', id, '--model', model, '--project-config-root', workspace, '--permission-mode', permissionMode, '--output-format', 'json', '--', `TOUCH[${file}]`], { cwd: worktree, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    assert.equal(code, 0, error || out);
    return { permissionMode, written: existsSync(file), denials: (JSON.parse(out) as { permission_denials?: unknown[] }).permission_denials?.length };
  };
  observed.current = await worker('claude-sonnet-5-6');
  observed.old = await worker('claude-opus-4-5');
  assert.deepEqual(observed.current, { permissionMode: 'auto', written: true, denials: 0 });
  assert.equal((observed.old as { refused?: string }).refused, 'unsupported_model', JSON.stringify(observed.old));
  console.log('PASS: a current model edits its worktree without approval; a model that would ask for every edit is refused.');
} finally {
  ws?.close();
  await app.cleanup();
  server.stop(true);
  writeFileSync(join(evidence, 'observed.json'), JSON.stringify(observed, null, 2));
}
