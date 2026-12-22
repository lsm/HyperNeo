import { request } from 'node:http';
import { dirname, join } from 'node:path';
import { sessionDoorPath } from '@hyperneo/daemon/lib/messaging/session-door';
import { readLocalCredential } from '@hyperneo/daemon/lib/pairing/local-credential';
import { spawnProcess } from '@hyperneo/daemon/lib/runtime-spawn';
import { WORKER_REPORT_KINDS } from '@hyperneo/shared/types/worker-report';
import { approveBrowserJoin } from './approve-browser-join.ts';
import { showSetupLink } from './open-setup.ts';
import { runPairQr } from './pair-qr.ts';
import { readCard } from './read-card.ts';
import { SESSION_CLI_USAGE } from './session-cli-commands.ts';

const TAILSCALE = ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'];

async function tailscale(args: string[]): Promise<unknown> {
  for (const command of TAILSCALE) {
    try {
      const child = spawnProcess([command, ...args], {
        stdout: 'pipe',
        stderr: 'ignore',
        env: { ...(process.env as Record<string, string>), TERM: process.env.TERM || 'dumb' },
      });
      const text = await new Response(child.stdout).text();
      if ((await child.exited) === 0) return JSON.parse(text);
    } catch {}
  }
  return null;
}

type Env = Record<string, string | undefined>;

export { SESSION_CLI_USAGE };

export function resolveSender(env: Env): string | null {
  if (env.HYPERNEO_SESSION_ID) return env.HYPERNEO_SESSION_ID;
  if (env.CODEX_THREAD_ID) return `codex-desktop:${env.CODEX_THREAD_ID}`;
  if (env.CLAUDE_CODE_SESSION_ID) return `claude-code:${env.CLAUDE_CODE_SESSION_ID}`;
  if (env.COPILOT_AGENT_SESSION_ID) return `copilot-cli:${env.COPILOT_AGENT_SESSION_ID}`;
  if (env.CURSOR_CONVERSATION_ID) return `cursor-cli:${env.CURSOR_CONVERSATION_ID}`;
  return null;
}

export function takeSendFrom(args: string[]): { args: string[]; from: string | null } {
  return args[0] === 'send' && args[2] === '--from' && args[3]?.trim() && !args[3].startsWith('-')
    ? { args: [args[0], args[1], ...args.slice(4)], from: args[3].trim() }
    : { args, from: null };
}

function isQuestionLine(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.trim().length <= 80 &&
    !/[\r\n]/.test(value)
  );
}

function parseQuestion(json: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(json);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const question = value as Record<string, unknown>;
    return typeof question.todoId === 'string' &&
      question.todoId.trim().length > 0 &&
      isQuestionLine(question.title) &&
      Array.isArray(question.options) &&
      question.options.length >= 2 &&
      question.options.length <= 6 &&
      question.options.every(isQuestionLine) &&
      (question.language === 'en' || question.language === 'zh-Hans')
      ? question
      : null;
  } catch {
    return null;
  }
}

export function planSessionCommand(
  args: string[],
  sender: string,
  now = Date.now()
): { value: { name: string; input: unknown } } | { reason: string } {
  const [command, target, ...rest] = args;
  if (command === 'usage') return planUsageCommand(args.slice(1), now);
  if (
    command === 'send' &&
    (target === '--from' ||
      target === '--breakdown' ||
      target === '--harder' ||
      target === '--remaining' ||
      target === '--question' ||
      rest.includes('--from'))
  )
    return { reason: SESSION_CLI_USAGE };
  if (command === 'send' && rest.includes('--harder')) {
    const [flag, harder, ...message] = rest;
    const text = message.join(' ').trim();
    if (message.some((arg) => arg.startsWith('--'))) return { reason: SESSION_CLI_USAGE };
    return target && flag === '--harder' && harder && !harder.startsWith('-') && text
      ? { value: { name: 'message.send', input: { to: target, text, kind: 'done', harder } } }
      : { reason: SESSION_CLI_USAGE };
  }
  if (command === 'send' && target && rest[0] === '--remaining') {
    const [, json, ...message] = rest;
    const text = message.join(' ');
    if (!json || !text.trim() || message.some((arg) => arg.startsWith('--')))
      return { reason: SESSION_CLI_USAGE };
    try {
      const remaining: unknown = JSON.parse(json);
      if (remaining && typeof remaining === 'object' && !Array.isArray(remaining))
        return {
          value: { name: 'message.send', input: { to: target, text, kind: 'done', remaining } },
        };
    } catch {}
    return {
      reason:
        '--remaining requires JSON like {"todoId":"<id>","items":["still to do"]}; use [] for items when nothing remains.',
    };
  }
  if (command === 'send' && rest.includes('--remaining')) return { reason: SESSION_CLI_USAGE };
  const questionIndex = rest[0] === '--kind' ? 2 : 0;
  if (command === 'send' && target && rest[questionIndex] === '--question') {
    const kind = questionIndex ? rest[1] : 'question';
    const [, json, ...message] = rest.slice(questionIndex);
    const text = message.join(' ');
    if (
      (kind !== 'question' && kind !== 'blocked') ||
      !json ||
      !text.trim() ||
      message.some((arg) => arg.startsWith('--'))
    )
      return { reason: SESSION_CLI_USAGE };
    const question = parseQuestion(json);
    return question
      ? { value: { name: 'message.send', input: { to: target, text, kind, question } } }
      : {
          reason:
            '--question requires JSON like {"todoId":"<id>","title":"Pick one","options":["A","B"],"language":"en"}; title and 2-6 options are one line of at most 80 characters, language en or zh-Hans.',
        };
  }
  if (command === 'send' && rest.includes('--question')) return { reason: SESSION_CLI_USAGE };
  if (command === 'send' && target && rest[0] === '--breakdown') {
    const [, json, ...message] = rest;
    const text = message.join(' ');
    if (!json || !text.trim() || message.some((arg) => arg.startsWith('--')))
      return { reason: SESSION_CLI_USAGE };
    try {
      const steps: unknown = JSON.parse(json);
      if (Array.isArray(steps) && steps.length)
        return {
          value: { name: 'message.send', input: { to: target, text, kind: 'done', steps } },
        };
    } catch {}
    return { reason: '--breakdown requires a nonempty JSON array of steps.' };
  }
  if (command === 'send' && rest.includes('--breakdown')) return { reason: SESSION_CLI_USAGE };
  if (command === 'send' && target && rest[0] === '--check') {
    const [, verdict, flag, steps, ...tail] = rest;
    const hasAttempt = tail[0] === '--attempt';
    const attempt = hasAttempt ? tail[1] : undefined;
    const message = hasAttempt ? tail.slice(2) : tail;
    const stepIds = steps?.split(',').map((id) => id.trim());
    const text = message.join(' ');
    return (verdict === 'pass' || verdict === 'fail') &&
      flag === '--steps' &&
      stepIds?.every(Boolean) &&
      (!hasAttempt || !!attempt?.trim()) &&
      !message.some((arg) => arg.startsWith('--')) &&
      text.trim()
      ? {
          value: {
            name: 'message.send',
            input: {
              to: target,
              text,
              check: { verdict, stepIds, ...(attempt ? { attempt } : {}) },
            },
          },
        }
      : { reason: SESSION_CLI_USAGE };
  }
  if (
    command === 'send' &&
    (rest.includes('--check') || rest.includes('--steps') || rest.includes('--attempt'))
  )
    return { reason: SESSION_CLI_USAGE };
  if (command === 'send' && target && rest[0] === '--kind') {
    const kind = WORKER_REPORT_KINDS.find((value) => value === rest[1]);
    const text = rest.slice(2).join(' ');
    return kind && text.trim()
      ? { value: { name: 'message.send', input: { to: target, text, kind } } }
      : { reason: SESSION_CLI_USAGE };
  }
  if (command === 'send' && rest.includes('--kind')) return { reason: SESSION_CLI_USAGE };
  if (command === 'send' && target && rest.join(' ').trim())
    return {
      value: {
        name: 'message.send',
        input: {
          to: target,
          text: rest.join(' '),
        },
      },
    };
  if (command === 'build' && !target && !rest.length)
    return { value: { name: 'system.build', input: {} } };
  if (command === 'reserve-restart' && !target && !rest.length)
    return { value: { name: 'system.restart.reserve', input: {} } };
  if (command === 'open' && !rest.length && (!target || target === '--print'))
    return { value: { name: 'device.setup.link', input: {} } };
  if (
    command === 'codex-setup' &&
    !rest.length &&
    (!target || target === '--undo' || target === '--no-remote-control')
  )
    return {
      value: {
        name: 'system.codex.setup',
        input: { undo: target === '--undo', noRemoteControl: target === '--no-remote-control' },
      },
    };
  if (command === 'pair') return planPairCommand(args.slice(1));
  if (command === 'devices' && !target) return { value: { name: 'device.list', input: {} } };
  if (command === 'devices' && target === 'pending' && !rest.length)
    return { value: { name: 'device.pair.pending', input: { forManagement: true } } };
  if (command === 'devices' && target === 'cancel' && rest.length === 1 && rest[0])
    return { value: { name: 'device.pair.cancel', input: { id: rest[0] } } };
  if (command === 'devices' && target === 'reset-human' && !rest.length)
    return { value: { name: 'device.reset_human', input: {} } };
  if (
    command === 'devices' &&
    (target === 'revoke' || target === 'remove') &&
    rest.length === 1 &&
    rest[0]
  )
    return {
      value: {
        name: 'device.revoke',
        input: { deviceId: rest[0], ...(target === 'remove' ? { unconfirmedOnly: true } : {}) },
      },
    };
  if (command === 'question' && target && !rest.length)
    return { value: { name: 'neo.question.get', input: { questionId: target } } };
  if (command === 'wake') return planWakeCommand(target, rest, now);
  return { reason: SESSION_CLI_USAGE };
}

export function planWakeCommand(
  mode: string | undefined,
  rest: string[],
  now: number
): { value: { name: string; input: unknown } } | { reason: string } {
  if (mode === 'list' && !rest.length) return { value: { name: 'schedule.self.list', input: {} } };
  if (mode === 'delete' && rest.length === 1 && rest[0])
    return { value: { name: 'schedule.self.delete', input: { scheduleId: rest[0] } } };
  const [minutes, ...words] = rest;
  const note = words.join(' ').trim();
  if ((mode !== 'in' && mode !== 'every') || !/^\d{1,6}$/.test(minutes ?? '') || !note)
    return { reason: SESSION_CLI_USAGE };
  const ms = Number(minutes) * 60_000;
  if (ms < 60_000) return { reason: 'hyperneo wake: <minutes> must be at least 1.' };
  return {
    value: {
      name: 'schedule.self.create',
      input: {
        cadence: mode === 'in' ? { kind: 'once', at: now + ms } : { kind: 'every', everyMs: ms },
        note,
      },
    },
  };
}

const USAGE_FLAGS: Record<string, (value: string) => boolean> = {
  '--from': (value) => !Number.isNaN(Date.parse(value)),
  '--to': (value) => !Number.isNaN(Date.parse(value)),
  '--days': (value) => /^\d{1,5}$/.test(value) && Number(value) > 0,
  '--bucket': (value) => ['hour', 'day', 'week', 'month'].includes(value),
  '--by': (value) => ['source', 'model', 'attribution'].includes(value),
};

function planUsageCommand(
  args: string[],
  now: number
): { value: { name: string; input: unknown } } | { reason: string } {
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = [args[i], args[i + 1]];
    if (!value || !Object.hasOwn(USAGE_FLAGS, flag) || !USAGE_FLAGS[flag](value))
      return { reason: SESSION_CLI_USAGE };
    flags[flag] = value;
  }
  const to = flags['--to'] ? Date.parse(flags['--to']) : now;
  const from = flags['--from']
    ? Date.parse(flags['--from'])
    : to - Number(flags['--days'] ?? 7) * 86_400_000;
  return {
    value: {
      name: 'usage.query',
      input: {
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
        bucket: flags['--bucket'] ?? 'day',
        groupBy: flags['--by'] ?? 'source',
      },
    },
  };
}

function planPairCommand(
  args: string[]
): { value: { name: string; input: unknown } } | { reason: string } {
  if (args.length === 1 && args[0] === '--reset-lockout')
    return { value: { name: 'device.pair.reset_lockout', input: {} } };
  const input: { kind: string; name?: string } = { kind: 'human' };
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = [args[i], args[i + 1]];
    if (!value) return { reason: SESSION_CLI_USAGE };
    if (flag === '--kind') input.kind = value;
    else if (flag === '--name') input.name = value;
    else return { reason: SESSION_CLI_USAGE };
  }
  return { value: { name: 'device.pair.create', input } };
}

async function post(socketPath: string, body: unknown): Promise<{ status: number; body: unknown }> {
  const credential = await readLocalCredential(join(dirname(socketPath), 'local-rpc.credential'));
  return new Promise((resolve, reject) => {
    const call = request(
      {
        socketPath,
        path: '/',
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
          })
        );
      }
    );
    call.on('error', reject);
    call.end(JSON.stringify(body));
  });
}

export async function runSessionCommand(args: string[], env: Env = process.env): Promise<number> {
  if (args[0] === 'desktop-mcp') {
    const { runDesktopMcp } = await import('./desktop-mcp.ts');
    await runDesktopMcp(args.slice(1));
    return 0;
  }
  if (args[0] === 'read') return readCard(args.slice(1), env.HYPERNEO_DATA_DIR);
  if (args[0] === 'remote') {
    const { runRemoteCommand } = await import('./remote-cli.ts');
    return runRemoteCommand(args.slice(1), env);
  }
  if (args[0] === 'config') {
    const { runConfigCommand } = await import('./config-cli.ts');
    return runConfigCommand(args.slice(1), env);
  }
  if (args[0] === 'service') {
    if (process.platform !== 'darwin') {
      console.error('hyperneo service requires macOS.');
      return 1;
    }
    const { runService } = await import('./service-cli.ts');
    return runService(args.slice(1));
  }
  if (args[0] === 'codex-setup' && process.platform !== 'darwin') {
    console.error('Codex setup requires macOS.');
    return 1;
  }
  const explicit = takeSendFrom(args);
  args = explicit.args;
  const sender =
    explicit.from ??
    resolveSender(env) ??
    (['pair', 'devices', 'open', 'reserve-restart', 'codex-setup', 'usage'].includes(args[0])
      ? 'cli'
      : null);
  if (!sender) {
    console.error(
      `hyperneo ${args[0] ?? 'send'}: no sender. ${args[0] === 'send' ? 'Pass --from <session-id>, or run' : 'Run'} it inside a HyperNeo, Codex, Claude Code, Copilot or Cursor session (HYPERNEO_SESSION_ID, CODEX_THREAD_ID, CLAUDE_CODE_SESSION_ID, COPILOT_AGENT_SESSION_ID or CURSOR_CONVERSATION_ID).`
    );
    return 1;
  }
  const door = env.HYPERNEO_SESSION_DOOR ?? sessionDoorPath();
  const call = async (name: string, input: unknown) => {
    const reply = await post(door, { sender, name, input }).catch((error: Error) => ({
      body: { error: `the HyperNeo daemon is not reachable at ${door}: ${error.message}` },
    }));
    const { kind, value, error, message } = reply.body as Record<string, unknown>;
    return kind === 'completed'
      ? value
      : { ok: false, accepted: false, reason: error ?? message ?? kind };
  };
  if (args.length === 2 && args[0] === 'devices' && args[1] === 'approve')
    return approveBrowserJoin(call);
  if (args[0] === 'pair' && args.includes('--qr'))
    return runPairQr(args.slice(1), {
      call,
      tailscale,
      ask: async (question) => prompt(question) ?? '',
      print: (text) => console.log(text),
      now: Date.now,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
  const plan = planSessionCommand(args, sender);
  if ('reason' in plan) {
    console.error(plan.reason);
    return 1;
  }
  const reply = await post(door, { sender, ...plan.value }).catch((error: Error) => ({
    status: 0,
    body: { error: `the HyperNeo daemon is not reachable at ${door}: ${error.message}` },
  }));
  const outcome = reply.body as {
    kind?: string;
    value?: unknown;
    error?: string;
    message?: string;
  };
  if (reply.status !== 200 || outcome.kind !== 'completed') {
    console.error(outcome.error ?? outcome.message ?? JSON.stringify(outcome));
    return 1;
  }
  const value = outcome.value as {
    kind?: string;
    ok?: boolean;
    accepted?: boolean;
    reason?: string;
    health?: string;
    url?: string;
  };
  if (args[0] === 'open') {
    if (!value.accepted || !value.url) {
      console.error(value.reason ?? 'The daemon did not return a setup link.');
      return 1;
    }
    await showSetupLink(value.url, args[1] === '--print', env);
    return 0;
  }
  console.log(JSON.stringify(value, null, 2));
  return value.kind === 'rejected' || value.ok === false || value.health === 'fail' ? 1 : 0;
}
