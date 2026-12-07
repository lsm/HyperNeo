import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { CodexAppServer } from '../../../packages/daemon/src/lib/drivers/codex-app-server.ts';
import { startCodexBootstrapServer } from '../../../packages/daemon/src/lib/drivers/codex-app-server.ts';
import {
  type CodexDesktopAdapterDeps,
  createCodexDesktopAdapter,
  queueCodexMessage,
  readCodexThread,
  recordedCodexAccess,
} from '../../../packages/daemon/src/lib/drivers/codex-desktop-adapter.ts';
import { codexStatePath } from '../../../packages/daemon/src/storage/codex-desktop-read.ts';
import { ensureCodexDesktopProject } from '../../../packages/daemon/src/lib/drivers/codex-desktop-project.ts';
import {
  configureWorkerSandbox,
  workerWritableRoots,
} from '../../../packages/daemon/src/lib/drivers/worker-sandbox.ts';
import { NEO_WORKER_PERMISSION_MODES } from '../../../packages/shared/src/types/settings.ts';

const [runText, codex] = process.argv.slice(2);
assert(runText && codex && existsSync(codex));
const run = resolve(runText);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.CODEX_HOME, join(run, 'home/.codex'));
assert(!Object.keys(process.env).some((key) => /API_KEY|TOKEN/.test(key)));
const workspace = join(run, 'workspace');
for (const dir of ['home/.codex', 'workspace', 'evidence']) mkdirSync(join(run, dir), { recursive: true });
configureWorkerSandbox(() => 'off');

let desktopAbsent = false;
const threadStarts: unknown[] = [];
const turns: Record<string, unknown>[] = [];
const sendCalls: { method: string; params: Record<string, unknown>; result?: unknown }[] = [];
const deps: CodexDesktopAdapterDeps = {
  statePath: codexStatePath(join(run, 'home')),
  readSnapshot: async () => ({ roots: [], folders: [], threads: [] }),
  desktopRunning: async () => false,
  worktreesDir: join(run, 'worktrees'),
  machine: 'verify',
  now: Date.now,
  spawn: () => {
    throw new Error('no spawn in this check');
  },
  appServer: async (): Promise<CodexAppServer> => {
    const server = await startCodexBootstrapServer(codex);
    return {
      ...server,
      call: async (method, params) => {
        const call: (typeof sendCalls)[number] = { method, params };
        sendCalls.push(call);
        call.result = await server.call(method, params);
        return call.result;
      },
    };
  },
  bootstrapServer: async (): Promise<CodexAppServer> => {
    const server = await startCodexBootstrapServer(codex);
    return {
      ...server,
      call: async (method, params) => {
        const result = await server.call(method, params);
        if (method === 'thread/start') threadStarts.push({ params, result });
        return result;
      },
    };
  },
  prepareDesktopProject: ensureCodexDesktopProject,
  startDesktopTurn: async (threadId, request) => {
    turns.push(request);
    if (desktopAbsent)
      throw Object.assign(new Error('connect ENOENT ipc.sock'), { code: 'ENOENT' });
    const desktop = await startCodexBootstrapServer(codex);
    try {
      await desktop.call('thread/resume', {
        threadId,
        ...(request.permissions ? { permissions: request.permissions } : {}),
      });
      const turn = (await desktop.call('turn/start', request)) as { turn?: { id?: string } };
      return turn.turn?.id ?? '';
    } finally {
      await desktop.close();
    }
  },
  folderExists: existsSync,
  makeFolder: (folder) => mkdirSync(folder),
  homeDir: join(run, 'home'),
  gitCheckout: async () => null,
  newId: () => crypto.randomUUID(),
};
const adapter = createCodexDesktopAdapter(deps);

const expected = {
  bypassPermissions: ['never', undefined, 'dangerFullAccess'],
  auto: ['on-request', 'auto_review', 'workspaceWrite'],
  acceptEdits: ['on-request', 'user', 'workspaceWrite'],
  default: ['on-request', 'user', 'readOnly'],
} as const;
let failed = 0;
const startedIds: Partial<Record<string, string>> = {};
for (const permissionMode of NEO_WORKER_PERMISSION_MODES) {
  const before = threadStarts.length;
  const started = await adapter.start!(
    {
      place: { machine: 'verify', folder: workspace, name: 'verify' },
      title: `Permission ${permissionMode}`,
      message: 'settled',
      inPlace: true,
      permissionMode,
    },
    { from: 'user', caller: { source: 'rpc' } }
  );
  const applied = (threadStarts[before] as { result?: Record<string, unknown> } | undefined)?.result;
  const turn = turns.at(-1);
  const [approval, reviewer, policy] = expected[permissionMode];
  const seen = {
    started: started.ok ? started.value.watchHint : started,
    codex: {
      approvalPolicy: applied?.approvalPolicy,
      approvalsReviewer: applied?.approvalsReviewer,
      sandbox: (applied?.sandbox as { type?: string } | undefined)?.type,
    },
    turn: { approvalPolicy: turn?.approvalPolicy, sandboxPolicy: turn?.sandboxPolicy },
  };
  const pass =
    started.ok &&
    started.value.permissionMode === permissionMode &&
    seen.codex.approvalPolicy === approval &&
    (!reviewer || seen.codex.approvalsReviewer === reviewer) &&
    seen.codex.sandbox === policy &&
    turns.length === before + 1 &&
    (turn?.sandboxPolicy as { type?: string } | undefined)?.type === policy;
  if (!pass) failed++;
  console.log(`${pass ? 'PASS' : 'FAIL'} ${permissionMode} ${JSON.stringify(seen)}`);
  if (!started.ok) continue;
  startedIds[permissionMode] = started.value.ref.id;
  const detail = readCodexThread(deps.statePath, started.value.ref.id);
  const from = sendCalls.length;
  const queued = detail ? await queueCodexMessage(detail, 'continue', deps) : null;
  const widened = sendCalls
    .slice(from)
    .some(
      ({ params }) =>
        params.sandbox === 'danger-full-access' ||
        (params.sandboxPolicy as { type?: string } | undefined)?.type === 'dangerFullAccess'
    );
  const recordedTurn = detail
    ? recordedCodexAccess(readFileSync(detail.thread.rolloutPath, 'utf8').split('\n'))?.turn
    : undefined;
  const recorded = recordedTurn?.sandboxPolicy as
    | { type?: string; writableRoots?: string[] }
    | undefined;
  const roots = recorded?.writableRoots ?? [];
  const keepsRoots =
    recorded?.type === policy &&
    (policy !== 'workspaceWrite' ||
      ((recorded as { networkAccess?: boolean }).networkAccess === true &&
        workerWritableRoots(workspace).every((root) => roots.includes(root))));
  const delivered =
    reviewer === 'user'
      ? queued?.ok === false && queued.reason === 'unsupported' && sendCalls.length === from
      : !!queued?.ok;
  const keeps =
    delivered &&
    (!reviewer || recordedTurn?.approvalsReviewer === reviewer) &&
    keepsRoots &&
    detail?.thread.approvalMode === approval &&
    widened === (permissionMode === 'bypassPermissions');
  if (!keeps) failed++;
  console.log(
    `${keeps ? 'PASS' : 'FAIL'} ${permissionMode} follow-up ${JSON.stringify({
      approvalMode: detail?.thread.approvalMode,
      queued: queued?.ok ?? queued,
      fullAccess: widened,
      recordedSandbox: recorded?.type,
      recordedReviewer: recordedTurn?.approvalsReviewer,
      writableRoots: roots.length,
    })}`
  );
}
desktopAbsent = true;
for (const permissionMode of ['acceptEdits', 'default'] as const) {
  const before = threadStarts.length;
  const refused = await adapter.start!(
    {
      place: { machine: 'verify', folder: workspace, name: 'verify' },
      title: `No Desktop ${permissionMode}`,
      message: 'settled',
      inPlace: true,
      permissionMode,
    },
    { from: 'user', caller: { source: 'rpc' } }
  );
  const pass =
    !refused.ok && String(refused.detail).includes('Codex Desktop is not running');
  if (!pass) failed++;
  console.log(
    `${pass ? 'PASS' : 'FAIL'} ${permissionMode} without Desktop is refused ${JSON.stringify({ reason: refused.ok ? 'started' : refused.reason, threadStarts: threadStarts.length - before })}`
  );
}
desktopAbsent = false;
configureWorkerSandbox(() => 'always');
const sandboxed = join(run, 'sandboxed');
mkdirSync(join(sandboxed, '.' + 'git'), { recursive: true });
deps.prepareExecution = async () => ({
  ok: true,
  value: { directory: sandboxed, release: async () => {} },
});
for (const permissionMode of ['auto', 'acceptEdits', 'default'] as const) {
  const before = threadStarts.length;
  const started = await adapter.start!(
    {
      place: { machine: 'verify', folder: workspace, name: 'verify' },
      title: `Sandboxed ${permissionMode}`,
      message: 'settled',
      inPlace: true,
      permissionMode,
      preparation: { pack: 'verify', parameters: {}, sandbox: true },
    },
    { from: 'user', caller: { source: 'rpc' } }
  );
  const applied = (threadStarts[before] as { result?: Record<string, unknown> } | undefined)?.result;
  const [approval, reviewer] = expected[permissionMode];
  const seen = {
    started: started.ok ? started.value.watchHint : started,
    approvalPolicy: applied?.approvalPolicy,
    approvalsReviewer: applied?.approvalsReviewer,
    profile: (applied?.activePermissionProfile as { id?: string } | undefined)?.id,
  };
  const pass =
    started.ok &&
    seen.approvalPolicy === approval &&
    seen.approvalsReviewer === reviewer &&
    seen.profile === 'hyperneo-worker';
  if (!pass) failed++;
  console.log(`${pass ? 'PASS' : 'FAIL'} ${permissionMode} with worker sandbox ${JSON.stringify(seen)}`);
}
for (const permissionMode of ['auto', 'acceptEdits', 'default'] as const) {
  const detail = readCodexThread(deps.statePath, startedIds[permissionMode] ?? '');
  const from = sendCalls.length;
  const queued = detail ? await queueCodexMessage(detail, 'again', deps) : null;
  const recorded = detail
    ? (recordedCodexAccess(readFileSync(detail.thread.rolloutPath, 'utf8').split('\n'))?.turn
        .sandboxPolicy as { type?: string; writableRoots?: string[] } | undefined)
    : undefined;
  const policy = expected[permissionMode][2];
  const pass =
    (expected[permissionMode][1] === 'user'
      ? queued?.ok === false && queued.reason === 'unsupported' && sendCalls.length === from
      : !!queued?.ok) &&
    recorded?.type === policy &&
    (policy !== 'workspaceWrite' ||
      workerWritableRoots(workspace).every((root) => recorded.writableRoots?.includes(root)));
  if (!pass) failed++;
  console.log(
    `${pass ? 'PASS' : 'FAIL'} ${permissionMode} follow-up with worker sandbox on, thread unprepared ${JSON.stringify({ queued: queued?.ok ?? queued, recordedSandbox: recorded?.type, writableRoots: recorded?.writableRoots?.length ?? 0 })}`
  );
}
writeFileSync(join(run, 'evidence/codex-permission-mode.json'), JSON.stringify({ threadStarts, turns, sendCalls }, null, 2));
console.log(`failed=${failed}`);
process.exit(failed ? 1 : 0);
