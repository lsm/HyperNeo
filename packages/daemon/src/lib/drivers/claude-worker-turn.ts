import type { SpawnProcess } from '../runtime-spawn/index.ts';
import { z } from 'zod';

const KEEP_OPEN_IDLE_MS = 30 * 60_000;

export const CLAUDE_TURN_INPUT = [
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
  '--verbose',
];

const TurnOutput = z.union([
  z.object({ type: z.literal('result') }),
  z.object({
    type: z.literal('control_response'),
    response: z.object({ request_id: z.string(), error: z.string().optional() }),
  }),
]);

type RemoteControlSwitch = (name: string) => Promise<{ error?: string }>;
const running = new Map<string, RemoteControlSwitch>();

function readTurnOutput(line: string) {
  if (!line.includes('"result"') && !line.includes('"control_response"')) return undefined;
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
  keepOpenIdleMs = KEEP_OPEN_IDLE_MS
): Promise<void> {
  const { promise: finished, resolve: finish } = Promise.withResolvers<void>();
  const asked = new Map<string, (answer: { error?: string }) => void>();
  let idle: ReturnType<typeof setTimeout> | undefined;
  const say = (entry: object) => {
    stdin?.write(`${JSON.stringify(entry)}\n`);
    stdin?.flush?.();
  };
  const switchOn: RemoteControlSwitch = (name) =>
    new Promise((resolve) => {
      const request_id = crypto.randomUUID();
      asked.set(request_id, resolve);
      say({
        type: 'control_request',
        request_id,
        request: { subtype: 'remote_control', enabled: true, name },
      });
    });
  const release = () => {
    if (running.get(cliSessionId) === switchOn) running.delete(cliSessionId);
    stdin?.end();
  };
  const end = () => {
    clearTimeout(idle);
    release();
    for (const answer of asked.values()) answer({ error: 'The Claude turn ended.' });
    finish();
  };
  let remote = false;
  let ended = false;
  const take = (line: string) => {
    const output = readTurnOutput(line);
    if (output?.type === 'control_response') {
      const { request_id, error } = output.response;
      remote ||= asked.has(request_id) && !error;
      asked.get(request_id)?.({ error });
      asked.delete(request_id);
    }
    if (output?.type === 'result') {
      ended = true;
      finish();
    }
    if (!ended) return;
    clearTimeout(idle);
    if (!remote && !asked.size) return release();
    idle = setTimeout(release, keepOpenIdleMs);
    idle.unref?.();
  };
  running.set(cliSessionId, switchOn);
  say({ type: 'user', message: { role: 'user', content: message } });
  void exited.then(end, end);
  if (stdout) void eachLine(stdout, take).catch(() => {});
  return finished;
}
