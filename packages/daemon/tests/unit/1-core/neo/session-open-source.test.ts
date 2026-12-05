import { describe, expect, test } from 'vitest';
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
});
