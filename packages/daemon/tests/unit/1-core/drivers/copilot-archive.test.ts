import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCopilotAdapter } from '../../../../src/lib/drivers/copilot-adapter';
import type {
  WorkAdapter,
  WorkCallContext,
  WorkSessionFact,
  WorkStarted,
} from '../../../../src/lib/drivers/types';

const context = { from: 'chat', caller: { source: 'rpc' } } as WorkCallContext;
const runs: { run: string; close: () => Promise<void> }[] = [];
function setup(flag = '', desktop?: WorkAdapter, timeoutMs?: number) {
  const run = mkdtempSync(join(tmpdir(), 'copilot-archive-'));
  mkdirSync(join(run, 'home'));
  const source = fileURLToPath(new URL('../../../fixtures/copilot-sdk.ts', import.meta.url));
  const cliPath = join(run, 'copilot');
  const rows: WorkSessionFact[] = [];
  const saving = { fail: false };
  writeFileSync(
    cliPath,
    `#!/usr/bin/env bun\nprocess.argv.push('--production-version', '--durable-inputs', ${JSON.stringify(flag)}); await import(${JSON.stringify(source)});\n`,
    { mode: 0o700 }
  );
  const deps = {
    resolveCliPath: async () => cliPath,
    directory: join(run, 'owned'),
    machine: 'test',
    homeDir: join(run, 'home'),
    env: { HOME: join(run, 'home'), PATH: process.env.PATH ?? '' },
    folderExists: existsSync,
    makeFolder: (folder: string) => mkdirSync(folder),
    desktop,
    timeoutMs,
    saveSessions: async (saved: WorkSessionFact[]) => {
      if (saving.fail) throw new Error('write lane full');
      rows.push(...saved);
    },
    readSession: (id: string) => rows.filter((row) => row.id === id).at(-1) ?? null,
  };
  const discovery = { id: 'copilot-cli', capabilities: ['find'] as const, find: () => [] };
  let adapter = createCopilotAdapter(discovery, deps);
  runs.push({ run, close: () => adapter.close() });
  const calls = (): { method: string; pid: number }[] =>
    readFileSync(join(run, 'calls.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  return {
    run,
    rows,
    saving,
    calls,
    get adapter() {
      return adapter;
    },
    crash() {
      const old = adapter;
      adapter = createCopilotAdapter(discovery, deps);
      return old;
    },
    async restart() {
      await adapter.close();
      adapter = createCopilotAdapter(discovery, deps);
    },
    async start(message: string) {
      const result = await adapter.start!(
        {
          place: { machine: 'test', folder: run, name: 'fixture' },
          title: 'Archive',
          model: 'synthetic-model',
          message,
        },
        context
      );
      if (!result.ok) throw new Error(JSON.stringify(result));
      return result.value;
    },
    archive: (work: WorkStarted, admit = () => null) => adapter.archive!(work.ref, admit),
    find: (includeClosed: boolean) => adapter.find({ includeClosed, limit: 20 }),
  };
}
afterEach(async () => {
  for (const { run, close } of runs.splice(0)) {
    await close();
    rmSync(run, { recursive: true, force: true });
  }
});
async function settled(f: ReturnType<typeof setup>, work: WorkStarted) {
  for (let poll = 0; poll < 2000; poll++) {
    const result = await f.adapter.status!(work.ref);
    if (result.ok && result.value.status === 'done') return;
    await new Promise((done) => setTimeout(done, 5));
  }
  throw new Error('no terminal evidence');
}

async function exited(pid: number) {
  for (let poll = 0; poll < 2000; poll++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((done) => setTimeout(done, 5));
  }
  throw new Error('worker still running');
}

describe('Copilot owned archive', () => {
  test('archives settled owned work in HyperNeo only, hides it from open work and refuses input', async () => {
    const f = setup();
    expect(f.adapter.capabilities).toContain('archive');
    const work = await f.start('settled');
    await settled(f, work);
    const before = f.calls().length;
    const record = join(f.run, 'owned', `${work.ref.id}.json`);
    utimesSync(record, 1_000, 1_000);
    expect(await f.archive(work)).toEqual({ ok: true, value: { archived: true } });
    expect(statSync(record).mtimeMs).toBe(1_000_000);
    expect(await f.archive(work)).toEqual({ ok: true, value: { archived: false } });
    expect((await f.find(false)).flatMap((group) => group.work)).toEqual([]);
    const [group] = await f.find(true);
    expect(group).toMatchObject({ openCount: 0, archivedCount: 1 });
    expect(group.work).toMatchObject([{ ref: work.ref, status: 'stopped' }]);
    expect(await f.adapter.send!(work.ref, 'settled', context)).toMatchObject({
      ok: false,
      reason: 'not_open',
    });
    expect(await f.adapter.rename!(work.ref, 'Renamed', context)).toMatchObject({
      ok: false,
      reason: 'not_open',
      notSent: true,
    });
    expect(f.calls()).toHaveLength(before);
    await f.restart();
    expect(await f.adapter.status!(work.ref)).toMatchObject({
      ok: true,
      value: { status: 'stopped', lastReply: 'REPLY_1' },
    });
    expect(existsSync(join(f.run, 'owned', work.ref.id, 'session-state', work.ref.id))).toBe(true);
  });

  test('unarchives owned work in place and reports open work as already open', async () => {
    const f = setup();
    expect(f.adapter.capabilities).toContain('unarchive');
    const work = await f.start('settled');
    await settled(f, work);
    await f.archive(work);
    const record = join(f.run, 'owned', `${work.ref.id}.json`);
    utimesSync(record, 1_000, 1_000);
    expect(await f.adapter.unarchive!(work.ref)).toEqual({ ok: true, value: { unarchived: true } });
    expect(statSync(record).mtimeMs).toBe(1_000_000);
    expect(await f.adapter.unarchive!(work.ref)).toEqual({
      ok: true,
      value: { unarchived: false },
    });
    expect((await f.find(false)).flatMap((group) => group.work)).toMatchObject([
      { ref: work.ref, status: 'done' },
    ]);
    expect(await f.adapter.status!(work.ref)).toMatchObject({
      ok: true,
      value: { status: 'done', lastReply: 'REPLY_1' },
    });
  });

  test('passes protection to the Copilot Desktop archive delegate', async () => {
    const directory = '/desktop/worker';
    const desktop: WorkAdapter = {
      id: 'copilot-desktop',
      capabilities: ['find', 'status', 'archive'],
      find: () => [],
      status: async (ref) => ({
        ok: true,
        value: {
          ref,
          title: 'Desktop worker',
          place: { name: 'Desktop worker', folder: directory, machine: 'test' },
          status: 'stopped',
          lastActivityAt: 0,
        },
      }),
      archive: async (_ref, admit, protection) => {
        const refused = await admit();
        if (refused) return refused;
        const decision = await protection?.(directory);
        const reason = typeof decision === 'string' ? decision : undefined;
        return {
          ok: true,
          value: { archived: true, worktree: { directory, removed: !reason, reason } },
        };
      },
    };
    const f = setup('', desktop);
    expect(
      await f.adapter.archive!(
        { adapter: 'copilot-cli', id: 'desktop-owned' },
        () => null,
        async (folder) => (folder === directory ? 'Open card references the checkout.' : undefined)
      )
    ).toEqual({
      ok: true,
      value: {
        archived: true,
        worktree: { directory, removed: false, reason: 'Open card references the checkout.' },
      },
    });
  });

  test('refuses to unarchive a Copilot Desktop session in HyperNeo', async () => {
    const desktop: WorkAdapter = {
      id: 'copilot-desktop',
      capabilities: ['find', 'status', 'archive'],
      find: () => [],
      status: async () => ({ ok: true, value: { status: 'stopped' } }) as never,
    };
    const f = setup('', desktop);
    expect(
      await f.adapter.unarchive!({ adapter: 'copilot-cli', id: 'desktop-owned' })
    ).toMatchObject({ ok: false, reason: 'unsupported' });
  });

  test('refuses live running work before asking for admission', async () => {
    const f = setup();
    const work = await f.start('hold');
    let admitted = 0;
    expect(
      await f.archive(work, () => {
        admitted++;
        return null;
      })
    ).toMatchObject({ ok: false, reason: 'busy' });
    expect(admitted).toBe(0);
  });

  test('refuses archive while start has saved the record but not connected yet', async () => {
    const f = setup('--held-connect');
    const starting = f.start('settled');
    let id: string | undefined;
    for (let poll = 0; poll < 2000 && !id; poll++) {
      const found = (await f.find(true)).flatMap((group) => group.work);
      id = found[0]?.ref.id;
      if (!id) await new Promise((done) => setTimeout(done, 5));
    }
    let admitted = 0;
    expect(
      await f.adapter.archive!({ adapter: 'copilot-cli', id: id! }, () => {
        admitted++;
        return null;
      })
    ).toMatchObject({ ok: false, reason: 'busy', notSent: true });
    expect(admitted).toBe(0);
    writeFileSync(join(f.run, 'release-connect'), 'release');
    await starting;
    expect((await f.find(false)).flatMap((group) => group.work)).toHaveLength(1);
  });

  test('returns the admission refusal and leaves orphaned work open', async () => {
    const f = setup();
    const work = await f.start('hold');
    await f.restart();
    const refusal = { ok: false as const, reason: 'human_only' as const, detail: 'Ask the human.' };
    expect(await f.archive(work, () => refusal)).toEqual(refusal);
    expect((await f.find(false)).flatMap((group) => group.work)).toHaveLength(1);
    expect(await f.archive(work)).toEqual({ ok: true, value: { archived: true } });
    expect(await f.adapter.status!(work.ref)).toMatchObject({
      ok: true,
      value: { status: 'stopped' },
    });
    const [archived] = (await f.find(true)).flatMap((group) => group.work);
    expect(archived).toMatchObject({ status: 'stopped' });
    expect(archived.watchHint).not.toContain('owner unavailable');
  });

  test('archived work that awaited permission no longer reports a pending request', async () => {
    const f = setup();
    const work = await f.start('permission');
    await f.restart();
    expect(await f.archive(work)).toEqual({ ok: true, value: { archived: true } });
    const status = await f.adapter.status!(work.ref, undefined, work.receipt);
    expect(status).toMatchObject({ ok: true, value: { status: 'stopped' } });
    if (!status.ok) throw new Error(status.detail);
    expect(status.value.waitingFor).toBeUndefined();
    expect(status.value.inputEvidence?.state).not.toBe('pending');
  });

  test('archived work left with an uncertain submission reports stopped', async () => {
    const f = setup();
    const work = await f.start('settled');
    await f.restart();
    const path = join(f.run, 'owned', `${work.ref.id}.json`);
    writeFileSync(
      path,
      JSON.stringify({
        ...JSON.parse(readFileSync(path, 'utf8')),
        pendingSubmission: true,
        snapshot: { status: 'unreachable', inputs: {} },
      })
    );
    expect(await f.adapter.status!(work.ref)).toMatchObject({ ok: false, reason: 'unreachable' });
    expect(await f.archive(work)).toEqual({ ok: true, value: { archived: true } });
    expect(await f.adapter.status!(work.ref)).toMatchObject({
      ok: true,
      value: { status: 'stopped' },
    });
  });

  test('writes the owned work row on each state change, ending archived and stopped', async () => {
    const f = setup();
    const work = await f.start('settled');
    await settled(f, work);
    await f.archive(work);
    const mine = f.rows.filter((row) => row.id === work.ref.id);
    expect(mine.map(({ status, archived }) => [status, archived ?? false])).toEqual([
      ['running', false],
      ['done', false],
      ['stopped', true],
    ]);
    expect(mine.every((row) => row.name === 'Archive' && row.lastActivityAt > 0)).toBe(true);
  });

  test('resends a work row whose save failed on the next save of the same state', async () => {
    const f = setup();
    f.saving.fail = true;
    const work = await f.start('hold');
    expect(f.rows).toEqual([]);
    f.saving.fail = false;
    await f.adapter.status!(work.ref);
    expect(f.rows.filter((row) => row.id === work.ref.id).map((row) => row.status)).toEqual([
      'running',
    ]);
  });

  test('keeps the last work row stopped when a resumed worker disconnects after send', async () => {
    const f = setup('', undefined, 4_000);
    const work = await f.start('settled');
    await settled(f, work);
    writeFileSync(join(f.run, 'block-ping'), 'withhold the snapshot ping response');

    expect(await f.adapter.send!(work.ref, 'hold', context)).toMatchObject({
      ok: false,
      reason: 'unreachable',
    });
    await f.find(true);

    expect(f.rows.filter((row) => row.id === work.ref.id).at(-1)?.status).toBe('stopped');
  });

  test('marks live owned work stopped when the adapter closes', async () => {
    const f = setup();
    const work = await f.start('hold');
    await f.adapter.close();
    expect(f.rows.filter((row) => row.id === work.ref.id).at(-1)).toMatchObject({
      status: 'stopped',
    });
  });

  test('marks owned work left live by a crash stopped when the adapter starts again', async () => {
    const f = setup();
    const work = await f.start('hold');
    const crashed = f.crash();
    await new Promise((done) => setTimeout(done, 0));
    const stopped = f.rows.filter((row) => row.id === work.ref.id).at(-1);
    expect(stopped).toMatchObject({ status: 'stopped' });
    await new Promise((done) => setTimeout(done, 5));
    const again = f.crash();
    await new Promise((done) => setTimeout(done, 0));
    expect(f.rows.filter((row) => row.id === work.ref.id).at(-1)).toEqual(stopped);
    await crashed.close();
    await again.close();
  });

  test('writes no row for a start the Copilot runtime refused before sending', async () => {
    const f = setup();
    const refused = await f.adapter.start!(
      {
        place: { machine: 'test', folder: f.run, name: 'fixture' },
        title: 'Refused',
        model: 'unknown',
        message: 'settled',
      },
      context
    );
    expect(refused).toMatchObject({ ok: false, reason: 'unsupported_model' });
    expect(f.rows).toEqual([]);
  });

  test('keeps the renamed title on work rows written after a live rename', async () => {
    const f = setup();
    const work = await f.start('hold');
    expect(await f.adapter.rename!(work.ref, 'Renamed', context)).toMatchObject({ ok: true });
    const renamedAt = f.rows.length;
    expect(await f.adapter.stop!(work.ref, context)).toMatchObject({ ok: true });
    const after = f.rows.slice(renamedAt).filter((row) => row.id === work.ref.id);
    expect(after.map((row) => row.status)).toContain('stopped');
    expect(after.every((row) => row.name === 'Renamed')).toBe(true);
  });

  test('rewrites a finished work row whose terminal save failed when the adapter starts again', async () => {
    const f = setup();
    const work = await f.start('hold');
    f.saving.fail = true;
    expect(await f.adapter.stop!(work.ref, context)).toMatchObject({ ok: true });
    f.saving.fail = false;
    expect(f.rows.filter((row) => row.id === work.ref.id).at(-1)?.status).toBe('running');
    const crashed = f.crash();
    await new Promise((done) => setTimeout(done, 0));
    expect(f.rows.filter((row) => row.id === work.ref.id).at(-1)?.status).toBe('stopped');
    await crashed.close();
  });

  test('advances the work row activity when input is queued during a running turn', async () => {
    const f = setup();
    const work = await f.start('hold');
    const before = f.rows.filter((row) => row.id === work.ref.id).at(-1)!;
    await new Promise((done) => setTimeout(done, 5));
    expect(await f.adapter.queue!(work.ref, 'queued', context)).toMatchObject({ ok: true });
    const after = f.rows.filter((row) => row.id === work.ref.id).at(-1)!;
    expect(after.status).toBe('running');
    expect(after.lastActivityAt).toBeGreaterThan(before.lastActivityAt);
  });

  test('the work session sync finds a dead owned worker and writes its row stopped', async () => {
    const f = setup();
    const work = await f.start('hold');
    const { pid } = f.calls().at(-1)!;
    process.kill(pid, 'SIGKILL');
    await exited(pid);
    expect(f.rows.filter((row) => row.id === work.ref.id).at(-1)?.status).toBe('running');
    await f.adapter.sessions!();
    expect(f.rows.filter((row) => row.id === work.ref.id).at(-1)?.status).toBe('stopped');
  });

  test('a restart writes nothing for owned rows that already match their records', async () => {
    const f = setup();
    const work = await f.start('settled');
    await settled(f, work);
    await f.archive(work);
    const written = f.rows.length;
    const crashed = f.crash();
    await new Promise((done) => setTimeout(done, 0));
    expect(f.rows.length).toBe(written);
    await crashed.close();
  });
});
