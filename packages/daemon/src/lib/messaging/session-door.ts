import { chmod, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import { z } from 'zod';
import { getDataDir } from '../data-dir.ts';
import { resolveClaudeRef } from '../drivers/claude-code-adapter.ts';
import type { ClaudeDesktopRecord } from '../drivers/claude-desktop-adapter.ts';
import { invokeOperation } from '../operations/invoke.ts';
import type { OperationCaller, OperationRegistry } from '../operations/registry.ts';
import { SESSION_DOOR_PRINCIPAL } from '../pairing/pairing-operations.ts';
import type { UpgradeIdentity } from '../pairing/upgrade-auth.ts';

const DOOR_OPERATIONS = new Set([
  'message.send',
  'neo.question.get',
  'schedule.self.create',
  'schedule.self.list',
  'schedule.self.delete',
  'system.build',
  'system.codex.setup',
  'system.restart.reserve',
  'device.pair.create',
  'device.pair.pending',
  'device.pair.cancel',
  'device.pair.approve',
  'device.pair.join.approve',
  'device.pair.join.pending',
  'device.pair.terminal_approval.get',
  'device.pair.terminal_approval.set',
  'device.pair.reset_lockout',
  'device.setup.link',
  'device.list',
  'device.revoke',
  'device.reset_human',
  'device.unpaired.list',
  'device.would_refuse.list',
  'usage.query',
]);
const MAX_BODY_BYTES = 256 * 1024;
const CLAUDE_CODE_PREFIX = 'claude-code:';
const ClaudeSessionId = z.uuid();

type ReadDesktopRecords = () => Promise<readonly ClaudeDesktopRecord[]>;

export function sessionDoorPath(): string {
  return join(getDataDir(), 'session-door.sock');
}

export function planSessionDoorCall(
  body: unknown,
  device?: UpgradeIdentity
):
  | { value: { name: string; input: unknown; caller: OperationCaller & { sessionId: string } } }
  | { reason: string } {
  const { sender, name, input } = (body ?? {}) as Record<string, unknown>;
  if (typeof sender !== 'string' || !sender.trim())
    return { reason: 'no_sender: the session door needs the calling session id.' };
  if (typeof name !== 'string' || !DOOR_OPERATIONS.has(name))
    return {
      reason: `not_allowed: the session door runs only ${[...DOOR_OPERATIONS].join(', ')}.`,
    };
  const { from: _from, ...rest } = (input ?? {}) as Record<string, unknown>;
  const kept = name === 'message.send' ? rest : (input ?? {});
  return {
    value: {
      name,
      input: kept,
      caller: {
        source: 'mcp',
        principal: SESSION_DOOR_PRINCIPAL,
        sessionId: sender.trim(),
        device,
      },
    },
  };
}

async function canonicalSender(sender: string, readDesktopRecords: ReadDesktopRecords) {
  if (!sender.startsWith(CLAUDE_CODE_PREFIX)) return sender;
  const id = sender.slice(CLAUDE_CODE_PREFIX.length);
  if (!ClaudeSessionId.safeParse(id).success) return sender;
  const records = (await readDesktopRecords()).filter((record) => record.desktopRegistered);
  const resolved = resolveClaudeRef({ adapter: 'claude-code', id }, records);
  return 'value' in resolved ? `${resolved.value.adapter}:${resolved.value.id}` : sender;
}

function doorAnswers(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

export async function startSessionDoor(
  registry: () => OperationRegistry,
  authenticate: (request: Request, remoteAddress: string | null) => Promise<UpgradeIdentity | null>,
  path = sessionDoorPath(),
  readDesktopRecords?: ReadDesktopRecords
) {
  if (await doorAnswers(path)) throw new Error(`another daemon already serves ${path}`);
  await rm(path, { force: true });
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) chunks.length = 0;
      else chunks.push(chunk);
    });
    request.on('end', async () => {
      const reply = (status: number, body: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(body));
      };
      if (size > MAX_BODY_BYTES)
        return reply(413, {
          error:
            'Request exceeds 256 KiB. Write the report to HYPERNEO_HANDOFF_DIR, call handoff.publish, then message.send {to, text, files: [reference]}.',
        });
      const device = await authenticate(
        new Request('http://localhost/', {
          headers: { authorization: request.headers.authorization ?? '' },
        }),
        null
      );
      if (!device || device.kind !== 'human')
        return reply(401, { error: 'Device pairing required' });
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return reply(400, { error: 'invalid_json' });
      }
      const plan = planSessionDoorCall(parsed, device);
      if ('reason' in plan) return reply(400, { error: plan.reason });
      const { name, input, caller } = plan.value;
      const sessionId = readDesktopRecords
        ? await canonicalSender(caller.sessionId, readDesktopRecords)
        : caller.sessionId;
      reply(200, await invokeOperation(registry(), name, input, { ...caller, sessionId }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    const previous = process.umask(0o177);
    try {
      server.listen(path, resolve);
    } finally {
      process.umask(previous);
    }
  });
  await chmod(path, 0o600);
  return {
    path,
    close: () =>
      new Promise<void>((resolve) =>
        server.close(() => void rm(path, { force: true }).then(resolve))
      ),
  };
}
