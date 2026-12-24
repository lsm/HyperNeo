import { expect, test } from 'bun:test';
import { claudeTurnSwitch, driveClaudeTurn } from '../../../../src/lib/drivers/claude-worker-turn';

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

function turn(keepOpenIdleMs?: number, switchAnswerMs?: number) {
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
    keepOpenIdleMs,
    switchAnswerMs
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
  const { id, written, seen, print, exit } = turn();
  expect(written).toEqual([
    { type: 'user', message: { role: 'user', content: 'Fix the parser' } } as never,
  ]);
  await print('{"type":"assistant"}\n{"type":"res');
  expect(seen).toEqual({ closed: false, finished: false });
  await print('ult"}\n');
  expect(seen).toEqual({ closed: true, finished: false });
  expect(claudeTurnSwitch(id)).toBeUndefined();
  exit(0);
  await settle();
  expect(seen.finished).toBe(true);
});

test('stays reachable while a background command runs after the turn', async () => {
  const { id, seen, print } = turn();
  const tasks = (...running: object[]) =>
    print(
      `${JSON.stringify({ type: 'system', subtype: 'background_tasks_changed', tasks: running })}\n`
    );
  await tasks({ task_id: 'b1' });
  await print('{"type":"result"}\n');
  expect(seen).toEqual({ closed: false, finished: false });
  expect(claudeTurnSwitch(id)).toBeDefined();
  await tasks();
  expect(seen.closed).toBe(true);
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

test('a later turn from another device is never cut off, however long it stays silent', async () => {
  const { id, written, seen, print } = turn(40);
  const switched = claudeTurnSwitch(id)!('Parser');
  const { request_id } = written[1];
  await print(`${JSON.stringify({ type: 'control_response', response: { request_id } })}\n`);
  await switched;
  await print('{"type":"result"}\n');
  await print('{"type":"assistant","parent_tool_use_id":null}\n');
  await new Promise((resolve) => setTimeout(resolve, 80));
  expect(seen.closed).toBe(false);
  await print('{"type":"result"}\n{"type":"assistant","parent_tool_use_id":"toolu_1"}\n');
  expect(seen.closed).toBe(false);
  await new Promise((resolve) => setTimeout(resolve, 80));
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

test('a switch Claude never answers fails and lets a later Open ask again', async () => {
  const { id, written, seen, print } = turn(undefined, 20);
  expect(await claudeTurnSwitch(id)!('Parser')).toEqual({
    error: 'Claude did not answer in time.',
  });
  const again = claudeTurnSwitch(id)!('Parser');
  const { request_id } = written[2];
  await print(`${JSON.stringify({ type: 'control_response', response: { request_id } })}\n`);
  expect(await again).toEqual({});
  expect(seen.closed).toBe(false);
});
