import { strict as assert } from 'node:assert';
import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  CodexRequestError,
  connectCodexAppServer,
  startCodexBootstrapServer,
} from '../../../packages/daemon/src/lib/drivers/codex-app-server.ts';
import {
  createCodexDesktopAdapter,
  readCodexThread,
} from '../../../packages/daemon/src/lib/drivers/codex-desktop-adapter.ts';
import { codexStatePath } from '../../../packages/daemon/src/storage/codex-desktop-read.ts';
import { SDKStatusReader } from '../../../packages/daemon/src/storage/sdk-status-reader.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { spawnProcess } from '../../../packages/daemon/src/lib/runtime-spawn/index.ts';

assert.equal(process.env.NODE_ENV, 'test');
const codex = process.env.CODEX_CLI_PATH;
assert(codex?.startsWith('/') && existsSync(codex), 'Set CODEX_CLI_PATH to the Codex executable');
const home = mkdtempSync('/tmp/codex-archive-');
const codexHome = join(home, '.codex');
mkdirSync(codexHome);
const socket = join(home, 'control.sock');
const env = { PATH: process.env.PATH ?? '', HOME: home, CODEX_HOME: codexHome };
Object.assign(process.env, env);
const daemon = spawn(codex, ['app-server', '--listen', `unix://${socket}`], {
  env,
  stdio: 'ignore',
});
const reader = new SDKStatusReader(join(home, 'unused-daemon.db'));
const exited = new Promise((resolve) => daemon.once('close', resolve));

async function waitForSocket() {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (existsSync(socket)) return connectCodexAppServer(socket);
    await Bun.sleep(100);
  }
  throw new Error('Shared Codex app-server did not listen');
}

try {
  const desktop = await waitForSocket();
  try {
    const { thread } = (await desktop.call('thread/start', { cwd: home })) as {
      thread: { id: string };
    };
    const threadId = thread.id;
    await desktop.call('thread/name/set', { threadId, name: 'Shared archive probe' });
    const statePath = codexStatePath(home);
    assert.equal(readCodexThread(statePath, threadId)?.thread.archived, 0);
    const loaded = await desktop.call('thread/loaded/list', {});
    assert.deepEqual(loaded, { data: [threadId], nextCursor: null });
    console.log('PASS throwaway thread is open on the shared app-server');

    let blockedReview: string | undefined;
    let leftoverReview: { id: string; rolloutPath: string } | undefined;
    const adapter = createCodexDesktopAdapter({
      statePath,
      readApprovalReviews: async () => {
        const reviews = await reader.readCodexApprovalReviews(statePath);
        return leftoverReview ? [leftoverReview, ...reviews] : reviews;
      },
      worktreesDir: join(codexHome, 'worktrees'),
      machine: 'synthetic',
      now: Date.now,
      spawn: spawnProcess,
      appServer: async () => {
        const server = await connectCodexAppServer(socket);
        return {
          call: async (method, params) => {
            if (blockedReview && method === 'thread/archive' && params.threadId === blockedReview) {
              const message = `thread ${blockedReview} already has an active writer`;
              throw new CodexRequestError(message, { code: -32600, message });
            }
            return server.call(method, params);
          },
          close: () => server.close(),
        };
      },
      bootstrapServer: () => startCodexBootstrapServer(codex),
      prepareDesktopProject: async () => {
        throw new Error('Unexpected project registration');
      },
      startDesktopTurn: async () => {
        throw new Error('Unexpected turn start');
      },
      folderExists: existsSync,
      makeFolder: mkdirSync,
      homeDir: home,
      gitCheckout: async () => null,
      newId: () => crypto.randomUUID(),
    });
    const guardian = process.argv.includes('--guardian');
    const children: { id: string; archived: number }[] = [];
    if (guardian) {
      const state = new Database(statePath);
      try {
        for (const [parent, complete] of [[threadId, true], [threadId, false], [crypto.randomUUID(), true]] as const) {
          const { thread: child } = (await desktop.call('thread/start', { cwd: home })) as {
            thread: { id: string };
          };
          await desktop.call('thread/name/set', { threadId: child.id, name: 'Guardian archive fixture' });
          const detail = readCodexThread(statePath, child.id);
          assert(detail);
          const path = detail.thread.rolloutPath;
          const [first, ...rest] = readFileSync(path, 'utf8').trimEnd().split('\n');
          const meta = JSON.parse(first!);
          Object.assign(meta.payload, {
            parent_thread_id: parent,
            source: { subagent: { other: 'guardian' } },
            thread_source: 'guardian_review',
          });
          const marker = { timestamp: meta.timestamp, type: 'event_msg',
            payload: { type: complete ? 'task_complete' : 'task_started', turn_id: crypto.randomUUID() } };
          writeFileSync(path, [JSON.stringify(meta), ...rest, JSON.stringify(marker), ''].join('\n'));
          state.prepare("UPDATE threads SET thread_source = 'guardian_review', source = ? WHERE id = ?")
            .run(JSON.stringify(meta.payload.source), child.id);
          children.push({ id: child.id, archived: Number(parent === threadId && complete) });
        }
      } finally {
        state.close();
      }
    }
    const archive = () => adapter.archive?.({ adapter: adapter.id, id: threadId }, () => null, undefined,
      guardian ? () => true : undefined);
    if (guardian) {
      blockedReview = children[0]!.id;
      const blocked = await archive();
      const parentArchived = readCodexThread(statePath, threadId)?.thread.archived;
      console.log(JSON.stringify({ reviewArchiveRefusal: blocked, parentArchived }));
      assert.equal(blocked?.ok === false && blocked.reason, 'busy');
      assert.equal(parentArchived, 1);
      blockedReview = undefined;
    }
    const fifo = join(home, 'leftover-review');
    let fifoWriterNeeded = false;
    let releaseBlockedRead: ReturnType<typeof setTimeout> | undefined;
    if (guardian && process.platform !== 'win32') {
      assert.equal(spawnSync('mkfifo', [fifo]).status, 0);
      leftoverReview = { id: crypto.randomUUID(), rolloutPath: fifo };
      releaseBlockedRead = setTimeout(() => {
        try {
          const writer = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
          try {
            fifoWriterNeeded = true;
            writeSync(writer, '{}\n');
          } finally {
            closeSync(writer);
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENXIO') throw error;
        }
      }, 4_000);
    }
    const result = await Promise.resolve(archive()).finally(() =>
      clearTimeout(releaseBlockedRead)
    );
    if (leftoverReview) {
      console.log(JSON.stringify({ fifoWriterNeeded, fifoStillPresent: statSync(fifo).isFIFO() }));
      assert.equal(fifoWriterNeeded, false, 'A stale approval-review path blocked worker archive');
      assert(statSync(fifo).isFIFO());
    }
    const archived = readCodexThread(statePath, threadId)?.thread.archived;
    console.log(JSON.stringify({ result, archived }));
    assert.deepEqual(result, { ok: true, value: { archived: !guardian } });
    assert.equal(archived, 1);
    console.log('PASS work archive persists the archived state');
    if (guardian) {
      const state = new Database(statePath, { readonly: true });
      try {
        const flags = children.map(({ id }) => (state.prepare('SELECT archived FROM threads WHERE id = ?').get(id) as { archived: number }).archived);
        console.log(JSON.stringify({ guardianArchiveFlags: flags }));
        assert.deepEqual(flags, children.map(({ archived }) => archived));
      } finally {
        state.close();
      }
    }
  } finally {
    await desktop.close();
  }
} finally {
  await reader.close();
  daemon.kill();
  await exited;
  rmSync(home, { recursive: true, force: true });
}
