import { describe, expect, test, vi } from 'vitest';
import { readNeoSessionSource } from '../../../../src/lib/neo/session-open-source';

const ref = { adapter: 'claude-desktop', id: 'local_worker' };
const remoteLink = 'https://claude.ai/code/session_01Abc';
const summary = {
  ref,
  title: 'Fix the parser',
  place: { machine: 'laptop', name: 'Chats' },
  status: 'done',
  lastActivityAt: 1,
  link: 'claude://claude.ai/epitaxy/local_worker',
};

function reader(
  remoteControl: Array<boolean>,
  request: unknown = { ok: true, value: { delivered: true } }
) {
  const calls: string[] = [];
  let reads = 0;
  const read = async (name: string) => {
    calls.push(name);
    if (name === 'work.remoteControl') return { kind: 'completed' as const, value: request };
    const on = remoteControl[Math.min(reads++, remoteControl.length - 1)];
    return {
      kind: 'completed' as const,
      value: {
        ok: true,
        value: {
          ...summary,
          remoteControl: on,
          ...(on ? { remoteLink } : {}),
        },
      },
    };
  };
  return { read: read as never, calls };
}

describe('readNeoSessionSource', () => {
  test('reads a bare Claude Desktop id without searching the other apps', async () => {
    const { read, calls } = reader([true]);
    const result = await readNeoSessionSource('local_worker', () => null, read);
    expect(calls).toEqual(['work.status']);
    expect(result).toMatchObject({
      status: 'found',
      source: { adapter: 'claude-desktop', id: 'local_worker', link: remoteLink },
    });
  });

  test('following a worker turns its Remote Control on and returns the link once it is on', async () => {
    const { read, calls } = reader([false, false, true]);
    const outcome = await readNeoSessionSource(
      ref,
      () => null,
      read,
      true,
      async () => {}
    );
    expect(calls.slice(0, 2)).toEqual(['work.status', 'work.remoteControl']);
    expect(outcome).toMatchObject({
      status: 'found',
      source: { link: remoteLink, remoteControl: true },
    });
  });

  test('following reports why Remote Control could not be turned on instead of a link', async () => {
    const refused = { ok: false, reason: 'not_delivered', detail: 'neo-helper did not answer' };
    const { read } = reader([false], refused);
    expect(
      await readNeoSessionSource(
        ref,
        () => null,
        read,
        true,
        async () => {}
      )
    ).toEqual({
      status: 'unavailable',
      source: null,
      detail: 'neo-helper did not answer',
    });
  });

  test('following gives up with a reason when Remote Control never shows as on', async () => {
    const { read } = reader([false]);
    expect(
      await readNeoSessionSource(
        ref,
        () => null,
        read,
        true,
        async () => {}
      )
    ).toMatchObject({ status: 'unavailable', source: null, detail: expect.any(String) });
  });

  test('following a worker that already has Remote Control on asks for nothing', async () => {
    const { read, calls } = reader([true]);
    expect(
      await readNeoSessionSource(
        ref,
        () => null,
        read,
        true,
        async () => {}
      )
    ).toMatchObject({ status: 'found' });
    expect(calls).not.toContain('work.remoteControl');
  });

  test('following a worker whose Remote Control the human turned off says so without waiting', async () => {
    const { read, calls } = reader([false], { ok: true, value: { delivered: false } });
    let slept = 0;
    const outcome = await readNeoSessionSource(
      ref,
      () => null,
      read,
      true,
      async () => {
        slept++;
      }
    );
    expect(outcome).toMatchObject({
      status: 'unavailable',
      detail: expect.stringContaining('turned off'),
    });
    expect(slept).toBe(0);
    expect(calls).toEqual(['work.status', 'work.remoteControl', 'work.status']);
  });

  test('following returns the link when Remote Control came on before the request', async () => {
    const { read } = reader([false, true], { ok: true, value: { delivered: false } });
    expect(
      await readNeoSessionSource(
        ref,
        () => null,
        read,
        true,
        async () => {}
      )
    ).toMatchObject({ status: 'found', source: { link: remoteLink, remoteControl: true } });
  });

  test('a plain link read leaves Remote Control alone', async () => {
    const { read, calls } = reader([false]);
    expect(await readNeoSessionSource(ref, () => null, read)).toMatchObject({
      status: 'found',
      source: { link: summary.link, remoteControl: false },
    });
    expect(calls).toEqual(['work.status']);
  });

  test('following a worker whose adapter has no Remote Control returns its link', async () => {
    const { read } = reader([false], { ok: false, reason: 'unsupported', detail: 'no verb' });
    expect(
      await readNeoSessionSource(
        { adapter: 'codex-desktop', id: 'thread' },
        () => null,
        read,
        true,
        async () => {}
      )
    ).toMatchObject({ status: 'found', source: { link: summary.link } });
  });
  test('linking a busy Codex thread beyond the folder listing finds it by full id', async () => {
    const thread = { adapter: 'codex-desktop', id: 'thread-beyond-listing' };
    const row = (workRef: object, title: string) => ({
      ...summary,
      ref: workRef,
      title,
      link: `codex://threads/${title}`,
    });
    const finds: unknown[] = [];
    const read = (async (name: string, input: unknown) => {
      if (name === 'work.status')
        return {
          kind: 'completed',
          value: {
            ok: false,
            reason: 'busy',
            detail: 'The Codex thread still has a live turn.',
          },
        };
      finds.push(input);
      return {
        kind: 'completed',
        value: {
          places: [
            {
              place: summary.place,
              lastActivityAt: 1,
              openCount: 3,
              archivedCount: 0,
              adapters: ['codex-desktop'],
              work: [
                row({ ...thread, daemon: 'paired' }, 'other-daemon'),
                row({ adapter: 'claude-desktop', id: thread.id }, 'other-adapter'),
                row(thread, 'busy-thread'),
              ],
            },
          ],
          unreachable: [],
        },
      };
    }) as never;
    for (const follow of [false, true])
      expect(
        await readNeoSessionSource(
          thread,
          () => null,
          read,
          follow,
          async () => {}
        )
      ).toMatchObject({
        status: 'found',
        source: { name: 'busy-thread', link: 'codex://threads/busy-thread' },
      });
    expect(finds[0]).toEqual({
      idPrefix: thread.id,
      adapters: ['codex-desktop'],
      includeClosed: true,
      localOnly: true,
      limit: 50,
    });
  });

  test('linking a busy Codex thread on a paired daemon finds it on that daemon', async () => {
    const thread = {
      adapter: 'codex-desktop',
      id: 'thread-remote',
      daemon: 'paired',
    };
    const finds: unknown[] = [];
    const read = (async (name: string, input: unknown) => {
      if (name === 'work.status')
        return {
          kind: 'completed',
          value: { ok: false, reason: 'busy', detail: 'live turn' },
        };
      finds.push(input);
      return {
        kind: 'completed',
        value: {
          places: [
            {
              place: summary.place,
              lastActivityAt: 1,
              openCount: 2,
              archivedCount: 0,
              adapters: ['codex-desktop'],
              work: [
                {
                  ...summary,
                  ref: { adapter: thread.adapter, id: thread.id },
                  title: 'local',
                },
                {
                  ...summary,
                  ref: thread,
                  title: 'remote',
                  link: 'codex://threads/remote',
                },
              ],
            },
          ],
          unreachable: [],
        },
      };
    }) as never;
    expect(await readNeoSessionSource(thread, () => null, read)).toMatchObject({
      status: 'found',
      source: { name: 'remote', link: 'codex://threads/remote' },
    });
    expect(finds).toEqual([
      {
        idPrefix: thread.id,
        adapters: ['codex-desktop'],
        includeClosed: true,
        localOnly: false,
        limit: 50,
      },
    ]);
  });
});

describe('readNeoSessionSource with checked Desktop links', () => {
  test('only exposes the owner-confirmed URL for this follow, including on an attached daemon', async () => {
    const worker = { ...ref, daemon: 'paired' };
    const confirmed = 'https://claude.ai/code/session_01Fresh';
    const requests: unknown[] = [];
    let result: unknown = { delivered: true, state: 'on', url: confirmed };
    const read: Parameters<typeof readNeoSessionSource>[2] = async (name, input) => {
      if (name === 'work.remoteControl') requests.push(input);
      return {
        kind: 'completed',
        value: {
          ok: true,
          value:
            name === 'work.remoteControl'
              ? result
              : { ...summary, ref: worker, remoteControl: 'on', remoteLink },
        },
      };
    };
    const readSource = (follow: boolean) =>
      readNeoSessionSource(worker, () => null, read, follow, undefined, true);
    expect((await readSource(false)).source).toMatchObject({ remoteControl: 'on', link: null });
    expect(requests).toEqual([]);
    expect((await readSource(true)).source).toMatchObject({ remoteControl: 'on', link: confirmed });
    result = { delivered: false, state: 'connecting' };
    expect((await readSource(true)).source).toMatchObject({
      remoteControl: 'connecting',
      link: null,
    });
    expect(requests).toEqual([{ ref: worker }, { ref: worker }]);
  });

  test('answers before the viewer gives up when Remote Control never settles', async () => {
    vi.useFakeTimers();
    try {
      const read: Parameters<typeof readNeoSessionSource>[2] = (name) =>
        name === 'work.remoteControl'
          ? new Promise(() => {})
          : Promise.resolve({ kind: 'completed', value: { ok: true, value: summary } });
      const outcome = readNeoSessionSource(ref, () => null, read, true, undefined, true);
      for (let turn = 0; turn < 20; turn++) await Promise.resolve();
      vi.advanceTimersByTime(45_000);
      expect(await outcome).toEqual({
        status: 'unavailable',
        source: null,
        detail: 'Remote Control is still turning on for this session. Tap Open again in a moment.',
        retryRef: ref,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test('withholds links from an older daemon that only reports delivery', async () => {
    const { read } = reader([true], { ok: true, value: { delivered: true } });
    const outcome = await readNeoSessionSource(ref, () => null, read, true, undefined, true);
    expect(outcome.source).toMatchObject({ remoteControl: 'connecting', link: null });
  });

  test('keeps a link retry after an internal Remote Control execution failure', async () => {
    const read: Parameters<typeof readNeoSessionSource>[2] = async (name) =>
      name === 'work.remoteControl'
        ? { kind: 'failed', code: 'execution_failed', message: 'Internal driver details' }
        : { kind: 'completed', value: { ok: true, value: summary } };
    const outcome = await readNeoSessionSource(ref, () => null, read, true, undefined, true);
    expect(outcome).toEqual({
      status: 'unavailable',
      source: null,
      detail: 'Could not check Remote Control for this session.',
      retryRef: ref,
    });
  });

  function archivedWorker(restored: unknown) {
    let archived = true;
    const restores: unknown[] = [];
    const read: Parameters<typeof readNeoSessionSource>[2] = async (name, input) => {
      if (name === 'neo.session.unarchive') {
        restores.push(input);
        archived = !(restored as { ok: boolean }).ok;
        return { kind: 'completed', value: restored };
      }
      if (name !== 'work.remoteControl')
        return {
          kind: 'completed',
          value: { ok: true, value: { ...summary, ...(archived ? { archived } : {}) } },
        };
      return {
        kind: 'completed',
        value: archived
          ? { ok: false, reason: 'not_open', detail: 'Fix the parser is archived.' }
          : { ok: true, value: { delivered: true, state: 'on', url: remoteLink } },
      };
    };
    return { read, restores };
  }

  test('opening an archived worker restores it and returns its link in one call', async () => {
    const { read, restores } = archivedWorker({ ok: true, value: { unarchived: true } });
    expect(
      await readNeoSessionSource(ref, () => null, read, true, undefined, true, true)
    ).toMatchObject({ status: 'found', source: { link: remoteLink, remoteControl: 'on' } });
    expect(restores).toEqual([{ ref }]);
  });

  test('opening an archived worker says why it could not be restored', async () => {
    const detail = 'Claude Desktop did not reopen it in time.';
    const { read } = archivedWorker({ ok: false, reason: 'not_delivered', detail });
    expect(await readNeoSessionSource(ref, () => null, read, true, undefined, true, true)).toEqual({
      status: 'unavailable',
      source: null,
      detail: `This session is archived and could not be restored. ${detail}`,
    });
  });

  test('reading a link or retrying a follow leaves an archived worker archived', async () => {
    const { read, restores } = archivedWorker({ ok: true, value: { unarchived: true } });
    await readNeoSessionSource(ref, () => null, read, false, undefined, true, true);
    expect(await readNeoSessionSource(ref, () => null, read, true, undefined, true)).toMatchObject({
      status: 'unavailable',
      detail: 'Fix the parser is archived.',
    });
    expect(restores).toEqual([]);
  });
});
