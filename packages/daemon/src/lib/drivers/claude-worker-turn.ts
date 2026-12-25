import type { SpawnProcess } from '../runtime-spawn/index.ts';
import { z } from 'zod';

const KEEP_OPEN_IDLE_MS = 30 * 60_000;
const SWITCH_ANSWER_MS = 20_000;

export const CLAUDE_TURN_INPUT = [
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
  '--verbose',
];

const TurnOutput = z.union([
  z.object({ type: z.literal('result') }),
  z.object({ type: z.literal('assistant'), parent_tool_use_id: z.string().nullish() }),
  z.object({
    type: z.literal('system'),
    subtype: z.literal('background_tasks_changed'),
    tasks: z.array(z.unknown()),
  }),
  z.object({
    type: z.literal('control_response'),
    response: z.object({ request_id: z.string(), error: z.string().optional() }),
  }),
]);

type RemoteControlSwitch = (name: string) => Promise<{ error?: string }>;
const running = new Map<string, RemoteControlSwitch>();

function readTurnOutput(line: string) {
  if (!/"(assistant|result|control_response|background_tasks_changed)"/.test(line))
    return undefined;
  try {
    return TurnOutput.safeParse(JSON.parse(line)).data;
  } catch {
    return undefined;
  }
}

async function eachLine(stream: ReadableStream<Uint8Array>, take: (line: string) => void) {
  const decoder = new TextDecoder();
  let rest = '';
  for await (const chunk of stream) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n');
    rest = lines.pop() ?? '';
    lines.forEach(take);
  }
}

export function claudeTurnSwitch(cliSessionId: string): RemoteControlSwitch | undefined {
  return running.get(cliSessionId);
}

export function driveClaudeTurn(
  cliSessionId: string,
  message: string,
  { stdin, stdout, exited }: Pick<SpawnProcess, 'stdin' | 'stdout' | 'exited'>,
  keepOpenIdleMs = KEEP_OPEN_IDLE_MS,
  switchAnswerMs = SWITCH_ANSWER_MS
): Promise<void> {
  const { promise: finished, resolve: finish } = Promise.withResolvers<void>();
  const asked = new Map<string, (answer: { error?: string }) => void>();
  let idle: ReturnType<typeof setTimeout> | undefined;
  const say = (entry: object) => {
    stdin?.write(`${JSON.stringify(entry)}\n`);
    stdin?.flush?.();
  };
  const answer = (request_id: string, reply: { error?: string }) => {
    asked.get(request_id)?.(reply);
    asked.delete(request_id);
    settle();
  };
  const switchOn: RemoteControlSwitch = (name) =>
    new Promise((resolve) => {
      const request_id = crypto.randomUUID();
      const late = setTimeout(
        () => answer(request_id, { error: 'Claude did not answer in time.' }),
        switchAnswerMs
      );
      asked.set(request_id, (reply) => {
        clearTimeout(late);
        resolve(reply);
      });
      say({
        type: 'control_request',
        request_id,
        request: { subtype: 'remote_control', enabled: true, name },
      });
    });
  let remote = false;
  let ended = false;
  let waiting = false;
  const release = () => {
    if (running.get(cliSessionId) === switchOn) running.delete(cliSessionId);
    stdin?.end();
  };
  const settle = () => {
    clearTimeout(idle);
    if (!ended || waiting || asked.size) return;
    if (!remote) return release();
    finish();
    idle = setTimeout(release, keepOpenIdleMs);
    idle.unref?.();
  };
  const end = () => {
    for (const request_id of asked.keys()) answer(request_id, { error: 'The Claude turn ended.' });
    clearTimeout(idle);
    release();
    finish();
  };
  const take = (line: string) => {
    const output = readTurnOutput(line);
    if (output?.type === 'control_response') {
      const { request_id, error } = output.response;
      remote ||= !error;
      answer(request_id, { error });
    }
    if (output?.type === 'system') waiting = output.tasks.length > 0;
    if (output?.type === 'result') ended = true;
    if (output?.type === 'assistant' && !output.parent_tool_use_id) ended = false;
    settle();
  };
  running.set(cliSessionId, switchOn);
  say({ type: 'user', message: { role: 'user', content: message } });
  void exited.then(end, end);
  if (stdout) void eachLine(stdout, take).catch(() => {});
  return finished;
}
