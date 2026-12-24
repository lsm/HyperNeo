import { expect, test } from 'bun:test';
import { claudeTurnSwitch, driveClaudeTurn } from '../../../../src/lib/drivers/claude-worker-turn';

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

function turn(keepOpenIdleMs?: number) {
  const id = crypto.randomUUID();
  const exited = Promise.withResolvers<number>();
  const output = new TransformStream<Uint8Array, Uint8Array>();
  const writer = output.writable.getWriter();
  const written: Array<{ type: string; request_id?: string }> = [];
  const seen = { closed: false, finished: false };
  void driveClaudeTurn(
    id,
    'Fix the parser',
    {
      stdin: {
        write: (line) => written.push(JSON.parse(line)),
        end: () => {
          seen.closed = true;
        },
      },
      stdout: output.readable,
      exited: exited.promise,
    },
    keepOpenIdleMs
  ).then(() => {
    seen.finished = true;
  });
  const print = async (text: string) => {
    await writer.write(new TextEncoder().encode(text));
    await settle();
  };
  return { id, written, seen, print, exit: exited.resolve };
}

test('sends the message as input and lets Claude exit once the turn ends', async () => {
  const { id, written, seen, print } = turn();
  expect(written).toEqual([
    { type: 'user', message: { role: 'user', content: 'Fix the parser' } } as never,
  ]);
  await print('{"type":"assistant"}\n{"type":"res');
  expect(seen).toEqual({ closed: false, finished: false });
  await print('ult"}\n');
  expect(seen).toEqual({ closed: true, finished: true });
  expect(claudeTurnSwitch(id)).toBeUndefined();
});

test('keeps a session opened elsewhere reachable for a while after its turn ends', async () => {
  const { id, written, seen, print } = turn(40);
  const switched = claudeTurnSwitch(id)!('Parser');
  const request_id = written[1].request_id;
  expect(written[1]).toMatchObject({
    type: 'control_request',
    request: { subtype: 'remote_control', enabled: true, name: 'Parser' },
  });
  await print(`${JSON.stringify({ type: 'control_response', response: { request_id } })}\n`);
  expect(await switched).toEqual({});
  await print('{"type":"result"}\n');
  expect(seen).toEqual({ closed: false, finished: true });
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(seen.closed).toBe(true);
});

test('answers a waiting switch when Claude exits', async () => {
  const { id, seen, exit } = turn();
  const switched = claudeTurnSwitch(id)!('Parser');
  exit(1);
  expect(await switched).toEqual({ error: 'The Claude turn ended.' });
  expect(seen.closed).toBe(true);
  expect(claudeTurnSwitch(id)).toBeUndefined();
});
