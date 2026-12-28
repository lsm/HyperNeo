import { planNeoWorkerName } from '../../../../src/lib/neo/worker-name.ts';
import { createWorkerNameSource } from '../../../../src/lib/drivers/worker-names.ts';
import { testDirectories } from '../../../helpers/temporary-directory';
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import fs from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCopilotAdapter } from '../../../../src/lib/drivers/copilot-adapter';
import { createCopilotDiscovery } from '../../../../src/lib/drivers/copilot-discovery';
import type { WorkTurnPage } from '../../../../src/storage/work-turn-page';
import type { PlaceGroup, WorkCallContext, WorkStarted } from '../../../../src/lib/drivers/types';

const createTestDirectory = testDirectories();

const fixtures: ReturnType<typeof setup>[] = [];
const context = { from: 'chat', caller: { source: 'rpc' } } as WorkCallContext;
const query = { includeClosed: true, limit: 20 };
function setup(projectFolder?: string) {
  const run = realpathSync(createTestDirectory(join(tmpdir(), 'copilot-history-')));
  mkdirSync(join(run, 'home'));
  const cliPath = join(run, 'copilot');
  const source = fileURLToPath(new URL('../../../fixtures/copilot-sdk.ts', import.meta.url));
  writeFileSync(
    cliPath,
    `#!/usr/bin/env bun\nprocess.argv.push('--production-version', '--durable-inputs'); await import(${JSON.stringify(source)});\n`,
    { mode: 0o700 }
  );
  const external = [
    { sessionId: 'external', cwd: '/synthetic/copilot-project', title: 'External', updatedAt: 1 },
  ];
  const discovery = createCopilotDiscovery({
    machine: 'test',
    now: Date.now,
    listSessions: async () => {
      if (existsSync(join(run, 'discovery-list-failure')))
        throw new Error('Synthetic discovery listing failure');
      return external;
    },
    ownSessions: async () => new Set(),
    projectFolder: () => projectFolder ?? run,
  });
  const deps = {
    resolveCliPath: async () => cliPath,
    directory: join(run, 'owned'),
    machine: 'test',
    projectFolder: () => projectFolder ?? run,
    env: { HOME: join(run, 'home'), PATH: process.env.PATH ?? '' },
    homeDir: join(run, 'home'),
    folderExists: existsSync,
    makeFolder: (p: string) => mkdirSync(p),
  };
  let adapter = createCopilotAdapter(discovery, deps);
  const f = {
    run,
    external,
    get adapter() {
      return adapter;
    },
    async restart() {
      await adapter.close();
      adapter = createCopilotAdapter(discovery, deps);
    },
    async start(message = 'history') {
      const result = await adapter.start!(
        {
          place: { machine: 'test', folder: run, name: 'Fixture' },
          title: 'Owned title',
          model: 'synthetic-model',
          message,
        },
        context
      );
      if (!result.ok) throw new Error(JSON.stringify(result));
      return result.value;
    },
    history(work: WorkStarted) {
      return join(run, 'owned', work.ref.id, 'session-state', work.ref.id, 'events.jsonl');
    },
    read(
      work: WorkStarted,
      around?: string,
      before = 2,
      after = 2,
      cursor?: WorkTurnPage['nextCursor']
    ) {
      return adapter.readTurns?.(work.ref.id, around, before, after, cursor);
    },
  };
  fixtures.push(f);
  return f;
}
afterEach(async () => {
  for (const f of fixtures.splice(0)) await f.adapter.close();
});

test('the full Copilot naming inventory survives the owned/external merge', async () => {
  const place = { machine: 'test', folder: '/synthetic/copilot-project', name: 'Project' };
  const fixture = setup(place.folder);
  for (let i = 1; i <= 25; i++)
    fixture.external.push({
      sessionId: `named-${i}`,
      cwd: place.folder,
      title: `Copilot copilot-project ${i}`,
      updatedAt: i + 1,
    });
  const normal: PlaceGroup[] = await fixture.adapter.find({ ...query, folder: place.folder });
  expect(normal.flatMap((group) => group.work)).toHaveLength(20);
  const naming = await createWorkerNameSource(() => [fixture.adapter], place)('copilot-cli');
  expect(naming.taken).toHaveLength(26);
  expect(planNeoWorkerName('copilot-cli', naming.place, naming.taken)).toBe(
    'Copilot copilot-project 26'
  );
});

async function spyOnJournalReads(file: string) {
  const handle = await open(file);
  try {
    const prototype = Object.getPrototypeOf(handle) as Pick<FileHandle, 'read'>;
    return spyOn(prototype, 'read');
  } finally {
    await handle.close();
  }
}

describe('Copilot owned history and discovery', () => {
  for (const later of [0, 80])
    test(`an oversized unreadable event with ${later} later records stays uncertain and uncached`, async () => {
      const f = setup();
      const work = await f.start('[worker-answer:small]\nDecision');
      await f.restart();
      const file = f.history(work);
      const oversizedStart = fs.statSync(file).size;
      appendFileSync(
        file,
        JSON.stringify({
          type: 'user.message',
          timestamp: '1990-01-01T00:00:00Z',
          data: {
            messageId: 'oversized',
            content: `[worker-answer:oversized]\n${'x'.repeat(300000)}`,
          },
        }) + '\n'
      );
      const oversizedEnd = fs.statSync(file).size;
      for (let n = 0; n < later; n++)
        appendFileSync(
          file,
          JSON.stringify({
            type: 'user.message',
            timestamp: '1990-01-01T00:00:00Z',
            data: { messageId: `after-${n}`, content: 'x'.repeat(2000) },
          }) + '\n'
        );
      const pageStart = fs.statSync(file).size - 262144;
      expect(pageStart).toBeGreaterThan(oversizedStart);
      expect(pageStart).toBeLessThan(oversizedEnd);
      const reads = await spyOnJournalReads(file);
      try {
        expect(await f.adapter.readInput!(work.ref.id, '[worker-answer:oversized]')).toBeNull();
        reads.mockClear();
        expect(await f.adapter.readInput!(work.ref.id, '[worker-answer:oversized]')).toBeNull();
        expect(reads.mock.calls.length).toBeGreaterThan(0);
        expect(await f.adapter.readInput!(work.ref.id, '[worker-answer:small]')).toMatchObject({
          role: 'user',
        });
        expect(readFileSync(join(f.run, 'calls.jsonl'), 'utf8')).not.toContain('session.resume');
      } finally {
        reads.mockRestore();
      }
    });

  test('unchanged missing inputs read no history again, but append, rewrite and replacement are visible', async () => {
    const f = setup();
    const work = await f.start();
    await f.restart();
    const file = f.history(work);
    const event = (name: string) =>
      JSON.stringify({
        type: 'user.message',
        timestamp: '1990-01-01T00:00:00Z',
        data: { messageId: name, content: `[worker-answer:${name}]\nDecision` },
      }) + '\n';
    appendFileSync(file, event('seed'));
    for (let n = 0; n < 160; n++)
      appendFileSync(file, event('noise').replace('Decision', 'x'.repeat(2000)));
    const reads = await spyOnJournalReads(file);
    const bytes = async () => {
      const results = await Promise.all(
        reads.mock.results.map((result) => (result.type === 'return' ? result.value : undefined))
      );
      return results.reduce((sum, result) => sum + (result?.bytesRead ?? 0), 0);
    };
    const find = (name: string) => f.adapter.readInput!(work.ref.id, `[worker-answer:${name}]`);
    try {
      expect(await find('late')).toBeNull();
      expect(await bytes()).toBeGreaterThan(300000);
      reads.mockClear();
      for (let n = 0; n < 3; n++) expect(await find('late')).toBeNull();
      expect(await bytes()).toBe(0);
      expect(await find('seed')).toMatchObject({ messageId: 'user:seed' });
      appendFileSync(file, event('late'));
      expect(await find('late')).toMatchObject({ messageId: 'user:late' });
      fs.utimesSync(file, 1000, 1000);
      expect(await find('next')).toBeNull();
      const stamp = fs.statSync(file);
      const text = readFileSync(file, 'utf8');
      writeFileSync(file, text.replaceAll('late', 'next'));
      fs.utimesSync(file, stamp.atime, stamp.mtime);
      expect(fs.statSync(file).mtimeMs).toBe(stamp.mtimeMs);
      expect(fs.statSync(file).size).toBe(stamp.size);
      expect(await find('next')).toMatchObject({ messageId: 'user:next' });
      expect(await find('last')).toBeNull();
      renameSync(file, file + '.preserved');
      writeFileSync(file, text.replaceAll('late', 'last'));
      fs.utimesSync(file, stamp.atime, stamp.mtime);
      expect(await find('last')).toMatchObject({ messageId: 'user:last' });
      await f.restart();
      reads.mockClear();
      expect(await find('late')).toBeNull();
      expect(await bytes()).toBeGreaterThan(300000);
      expect(readFileSync(join(f.run, 'calls.jsonl'), 'utf8')).not.toContain('session.resume');
    } finally {
      reads.mockRestore();
    }
  });

  test('finds an exact input marker beyond the recent input and byte windows after restart', async () => {
    const f = setup();
    const work = await f.start();
    const file = f.history(work);
    const event = (id: string, type: string, content: string, timestamp = '1990-01-01T00:00:00Z') =>
      JSON.stringify({ type, timestamp, data: { messageId: id, content } }) + '\n';
    appendFileSync(file, event('old-marker', 'user.message', '[worker-answer:old]\nStored answer'));
    appendFileSync(
      file,
      event(
        'future-marker',
        'user.message',
        '[worker-answer:future]\nStored answer',
        '2090-01-01T00:00:00Z'
      )
    );
    appendFileSync(
      file,
      event('quote', 'assistant.message', '[worker-answer:quote]\nAgent quotation')
    );
    appendFileSync(
      file,
      event('partial', 'user.message', '[worker-answer:partial]suffix\nAnother identity')
    );
    for (let n = 0; n < 160; n++)
      appendFileSync(file, event(`noise-${n}`, 'user.message', 'x'.repeat(2000)));
    expect(
      (await f.read(work, undefined, 10, 10))?.turns.some((turn) =>
        turn.text.includes('[worker-answer:')
      )
    ).toBe(false);
    await f.restart();
    for (const [marker, id] of [
      ['old', 'old-marker'],
      ['future', 'future-marker'],
    ])
      expect(await f.adapter.readInput?.(work.ref.id, `[worker-answer:${marker}]`)).toMatchObject({
        messageId: `user:${id}`,
        role: 'user',
      });
    for (const marker of ['quote', 'partial', 'missing'])
      expect(await f.adapter.readInput?.(work.ref.id, `[worker-answer:${marker}]`)).toBeNull();
    expect(await f.adapter.readInput?.('external', '[worker-answer:old]')).toBeNull();
    expect(readFileSync(join(f.run, 'calls.jsonl'), 'utf8')).not.toContain('session.resume');
  });

  test('reads user/tool/assistant text with stable IDs, deduplicates and survives restart without resume', async () => {
    const f = setup();
    const work = await f.start();
    const page = await f.read(work, undefined, 10, 10);
    expect(page?.turns.map((t) => [t.role, t.text])).toEqual([
      ['user', 'history'],
      ['tool', 'synthetic {"path":"fixture.txt"}'],
      ['tool', 'SYNTHETIC_TOOL_RESULT'],
      ['assistant', 'HISTORY_REPLY'],
    ]);
    expect(new Set(page?.turns.map((t) => t.messageId)).size).toBe(4);
    await f.restart();
    expect(await f.read(work, undefined, 10, 10)).toEqual(page);
    expect(readFileSync(join(f.run, 'calls.jsonl'), 'utf8')).not.toContain('session.resume');
    expect(await f.adapter.readTurns?.('external', undefined, 2, 2)).toBeNull();
  });

  test('pages older bounded history, preserves IDs and refuses rotated or truncated cursors', async () => {
    const f = setup();
    const work = await f.start();
    const file = f.history(work);
    for (let n = 0; n < 30; n++)
      appendFileSync(
        file,
        JSON.stringify({
          type: 'assistant.message',
          data: { messageId: `long-${n}`, content: 'x'.repeat(5000) },
          timestamp: new Date().toISOString(),
        }) + '\n'
      );
    appendFileSync(file, '{"type":"assistant.message"');
    const first = await f.read(work, undefined, 1, 1);
    expect(first?.turns).toHaveLength(3);
    expect(first?.turns[0].messageId).toBe('assistant:long-27');
    expect(first?.turns.every((t) => t.text.length <= 4000)).toBe(true);
    expect(first?.availability).toBe('incomplete');
    expect(first?.nextCursor).toBeDefined();
    const next = await f.read(work, undefined, 1, 1, first?.nextCursor);
    expect(next?.turns.at(-1)?.messageId).toBe('assistant:long-26');
    expect((await f.read(work, 'assistant:long-10', 1, 1))?.turns.map((t) => t.messageId)).toEqual([
      'assistant:long-9',
      'assistant:long-10',
      'assistant:long-11',
    ]);
    const original = readFileSync(file);
    writeFileSync(file, '{}\n');
    expect((await f.read(work, undefined, 1, 1, first?.nextCursor))?.availability).toBe(
      'reply_unavailable'
    );
    writeFileSync(file, original);
    renameSync(file, file + '.preserved');
    writeFileSync(file, '{}\n');
    expect((await f.read(work, undefined, 1, 1, first?.nextCursor))?.availability).toBe(
      'reply_unavailable'
    );
    expect((await f.read(work, '../../not-a-message'))?.availability).toBe('reply_unavailable');
  });

  test('owned status overrides both young and old external discovery heuristics, dedupes before title filtering', async () => {
    const f = setup();
    const completed = await f.start();
    const blocked = await f.start('permission');
    f.external.push(
      {
        sessionId: completed.ref.id,
        cwd: '/synthetic/copilot-project',
        title: 'Wrong external title',
        updatedAt: Date.now(),
      },
      {
        sessionId: blocked.ref.id,
        cwd: '/synthetic/copilot-project',
        title: 'Wrong external title',
        updatedAt: 1,
      }
    );
    const groups = await f.adapter.find(query);
    const work = groups.flatMap((g) => g.work);
    expect(work.filter((w) => w.ref.id === completed.ref.id)).toMatchObject([
      { title: 'Owned title', status: 'done' },
    ]);
    expect(work.filter((w) => w.ref.id === blocked.ref.id)).toMatchObject([
      { status: 'needs_you' },
    ]);
    expect(work.find((w) => w.ref.id === 'external')?.status).toBe('done');
    expect(
      (await f.adapter.find({ ...query, text: 'Wrong external' })).flatMap((g) => g.work)
    ).toEqual([]);
    expect(
      (await f.adapter.find({ ...query, text: 'Owned title' })).flatMap((g) => g.work)
    ).toHaveLength(2);
    await f.restart();
    const orphan = (await f.adapter.find(query))
      .flatMap((g) => g.work)
      .find((w) => w.ref.id === blocked.ref.id);
    expect(orphan?.status).toBe('needs_you');
    expect(orphan?.watchHint).toContain('unavailable');
    expect(readFileSync(join(f.run, 'calls.jsonl'), 'utf8')).not.toContain('session.resume');
  });
  test('bounded byte pages handle UTF-8, malformed records and oversized lines without mutating history', async () => {
    const f = setup();
    const work = await f.start();
    const file = f.history(work);
    appendFileSync(
      file,
      JSON.stringify({
        type: 'assistant.message',
        timestamp: new Date().toISOString(),
        data: { messageId: 'oversized', content: '界'.repeat(100000) },
      }) + '\n'
    );
    appendFileSync(
      file,
      'malformed\n' +
        JSON.stringify({
          type: 'unknown.fixture',
          timestamp: new Date().toISOString(),
          data: { content: 'DO_NOT_SHOW' },
        }) +
        '\n'
    );
    appendFileSync(
      file,
      JSON.stringify({
        type: 'assistant.message',
        timestamp: new Date().toISOString(),
        data: { messageId: 'tail', content: '尾部' },
      }) + '\n'
    );
    const original = readFileSync(file);
    const page = await f.read(work, undefined, 1, 1);
    expect(page?.turns.map((t) => t.text)).toEqual(['尾部']);
    expect(page?.availability).toBe('incomplete');
    expect(page?.nextCursor).toBeDefined();
    expect(readFileSync(file)).toEqual(original);
    const detail = await f.adapter.status!(work.ref, undefined, work.receipt);
    expect(detail).toMatchObject({
      ok: true,
      value: {
        lastReply: 'HISTORY_REPLY',
        inputEvidence: { replyReport: 'HISTORY_REPLY', replyAvailability: 'complete' },
      },
    });
    renameSync(file, file + '.preserved');
    symlinkSync(file + '.preserved', file);
    expect((await f.read(work))?.availability).toBe('reply_unavailable');
  });

  test('a clipped turn never ends in half of an emoji', async () => {
    const f = setup();
    const work = await f.start();
    appendFileSync(
      f.history(work),
      JSON.stringify({
        type: 'assistant.message',
        timestamp: new Date().toISOString(),
        data: { messageId: 'emoji-edge', content: `${'a'.repeat(3999)}😀 and more` },
      }) + '\n'
    );
    const [turn] = (await f.read(work, undefined, 0, 0))?.turns ?? [];
    expect(turn).toMatchObject({ text: 'a'.repeat(3999), textComplete: false });
  });

  test('find keeps grouped project and execution folder distinct and never completes uncertain accepted work', async () => {
    const f = setup('/synthetic/grouped-project');
    const work = await f.start();
    const path = join(f.run, 'owned', `${work.ref.id}.json`);
    await f.restart();
    const record = JSON.parse(readFileSync(path, 'utf8'));
    record.pendingSubmission = true;
    record.snapshot.status = 'unreachable';
    writeFileSync(path, JSON.stringify(record));
    const items = (
      await f.adapter.find({ ...query, folder: '/synthetic/grouped-project' })
    ).flatMap((g) => g.work);
    expect(items.find((w) => w.ref.id === work.ref.id)).toMatchObject({
      status: 'queued',
      place: { folder: '/synthetic/grouped-project' },
      watchHint: expect.stringContaining('unavailable'),
    });
    expect(await f.adapter.status!(work.ref)).toMatchObject({ ok: false, reason: 'unreachable' });
    expect(await f.adapter.status!(work.ref, undefined, work.receipt)).toMatchObject({
      ok: true,
      value: { execution: { directory: f.run }, lastReply: 'HISTORY_REPLY' },
    });
    expect(await f.adapter.find({ ...query, location: 'space:external-space' })).toEqual([]);
  });
  test('external title search happens before the 20-newest place window', async () => {
    const f = setup();
    for (let n = 0; n < 25; n++)
      f.external.push({
        sessionId: `new-${n}`,
        cwd: '/synthetic/copilot-project',
        title: `New item ${n}`,
        updatedAt: Date.now(),
      });
    f.external.push({
      sessionId: 'old-match',
      cwd: '/synthetic/copilot-project',
      title: 'Rare target',
      updatedAt: 1,
    });
    expect(
      (await f.adapter.find({ ...query, text: 'Rare target' }))
        .flatMap((g) => g.work)
        .map((w) => w.ref.id)
    ).toEqual(['old-match']);
  });

  test('find observes a live worker without pinging, writing its record or killing it', async () => {
    const f = setup();
    const work = await f.start('hold');
    const callsFile = join(f.run, 'calls.jsonl');
    const before = readFileSync(callsFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const record = join(f.run, 'owned', `${work.ref.id}.json`);
    const original = readFileSync(record);
    writeFileSync(join(f.run, 'block-ping'), 'withhold ping reply');
    expect(
      (await f.adapter.find(query)).flatMap((g) => g.work).find((w) => w.ref.id === work.ref.id)
        ?.status
    ).toBe('running');
    const after = readFileSync(callsFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(after.filter((c) => c.method === 'ping')).toHaveLength(
      before.filter((c) => c.method === 'ping').length
    );
    expect(after.some((c) => c.method === 'runtime.shutdown')).toBe(false);
    expect(readFileSync(record)).toEqual(original);
    expect(() => process.kill(before[0].pid, 0)).not.toThrow();
    renameSync(join(f.run, 'block-ping'), join(f.run, 'block-ping.released'));
    const followup = await f.adapter.send!(work.ref, 'finish', context);
    expect(followup.ok).toBe(true);
    expect(await f.adapter.status!(work.ref, undefined, work.receipt)).toMatchObject({
      ok: true,
      value: { status: 'done', lastReply: 'FIRST_REPLY' },
    });
  });

  test('owned discovery remains available when a cold external list fails; failure without owned work stays explicit', async () => {
    const f = setup();
    writeFileSync(join(f.run, 'discovery-list-failure'), 'fail');
    await expect(f.adapter.find(query)).rejects.toThrow('Synthetic discovery listing failure');
    const work = await f.start();
    await f.restart();
    const items = (await f.adapter.find(query)).flatMap((g) => g.work);
    expect(items).toMatchObject([{ ref: work.ref, status: 'done' }]);
    expect(items[0].watchHint).toContain('External Copilot discovery unavailable');
    expect(readFileSync(join(f.run, 'calls.jsonl'), 'utf8')).not.toContain('session.resume');
  });
  test.each(['unknown', 'delta', 'subagent', 'malformed'])(
    'paging over only %s records preserves the turn straddling the byte boundary',
    async (kind) => {
      const f = setup();
      const work = await f.start();
      const file = f.history(work);
      appendFileSync(
        file,
        JSON.stringify({
          type: 'assistant.message',
          timestamp: new Date().toISOString(),
          data: { messageId: 'boundary-turn', content: 'BOUNDARY'.repeat(600) },
        }) + '\n'
      );
      const boundary = Buffer.byteLength(readFileSync(file));
      const hidden = {
        type:
          kind === 'subagent'
            ? 'assistant.message'
            : kind === 'delta'
              ? 'assistant.message_delta'
              : 'unknown.fixture',
        timestamp: new Date().toISOString(),
        data: { messageId: 'hidden', content: 'not visible' },
        ...(kind === 'subagent' ? { agentId: 'child' } : {}),
        padding: '',
      };
      hidden.padding = 'x'.repeat(262000 - Buffer.byteLength(JSON.stringify(hidden) + '\n'));
      appendFileSync(
        file,
        kind === 'malformed' ? '!'.repeat(261999) + '\n' : JSON.stringify(hidden) + '\n'
      );
      const first = await f.read(work, undefined, 10, 10);
      expect(first?.turns).toEqual([]);
      expect(first?.nextCursor?.before).toBe(boundary);
      const second = await f.read(work, undefined, 10, 10, first?.nextCursor);
      expect(second?.turns.find((t) => t.messageId === 'assistant:boundary-turn')).toMatchObject({
        text: 'BOUNDARY'.repeat(600).slice(0, 4000),
        textComplete: false,
      });
    }
  );

  test('empty windows over an oversized line always move the cursor backwards', async () => {
    const f = setup();
    const work = await f.start();
    const file = f.history(work);
    appendFileSync(
      file,
      JSON.stringify({
        type: 'unknown.fixture',
        timestamp: new Date().toISOString(),
        data: {},
        padding: 'x'.repeat(600000),
      }) + '\n'
    );
    let cursor: WorkTurnPage['nextCursor'];
    let previous = readFileSync(file).length + 1;
    const ids: string[] = [];
    for (let n = 0; n < 10; n++) {
      const page = await f.read(work, undefined, 10, 10, cursor);
      expect(page).toBeDefined();
      ids.push(...page!.turns.map((t) => t.messageId));
      cursor = page?.nextCursor;
      if (!cursor) break;
      expect(cursor.before).toBeLessThan(previous);
      previous = cursor.before;
    }
    expect(cursor).toBeUndefined();
    expect(ids).toContain('assistant:reply-1');
  });
});
