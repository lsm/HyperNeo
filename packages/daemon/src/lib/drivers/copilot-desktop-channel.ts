import { constants, type Stats } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import WebSocket from 'ws';
import { z } from 'zod';
import { isProcessAlive } from '../runtime-descriptor.ts';
import { ownsListener } from './listener-owner.ts';
import type { Result } from './types.ts';
import { reject } from './work-operations.ts';

type Endpoint = { port: number; pid: number; token: string };
export type CopilotDesktopFrame = { type: string; [key: string]: unknown };
const Frame = z.looseObject({ type: z.string() });
const runPrefixes = ['ws.release', 'ws'];

function privateFile(info: Stats) {
  return info.isFile() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0;
}

async function readRunFile(path: string): Promise<string[]> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!privateFile(info)) return [];
    const bytes = Buffer.alloc(257);
    const { bytesRead: size } = await handle.read(bytes);
    return size < bytes.length ? bytes.toString('utf8', 0, size).trim().split(/\r?\n/) : [];
  } finally {
    await handle.close();
  }
}

async function* desktopAdvertisements(home: string) {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return;
  const directory = join(home, '.copilot', 'run');
  for (const prefix of runPrefixes) {
    try {
      const [portText, pidText] = await readRunFile(join(directory, `${prefix}.port`));
      const port = Number(portText);
      const pid = Number(pidText);
      if (
        !(
          Number.isInteger(port) &&
          port >= 1024 &&
          port <= 65535 &&
          Number.isSafeInteger(pid) &&
          pid > 1
        )
      )
        continue;
      const tokenPath = join(directory, `${prefix}.token`);
      if (privateFile(await lstat(tokenPath)) && isProcessAlive(pid)) {
        yield { port, pid, tokenPath };
      }
    } catch {}
  }
}

export async function copilotDesktopControlAvailable(home: string) {
  return !(await desktopAdvertisements(home).next()).done;
}

export async function readCopilotDesktopEndpoint(home: string): Promise<Endpoint | null> {
  for await (const { port, pid, tokenPath } of desktopAdvertisements(home)) {
    try {
      const [token, tokenPid] = await readRunFile(tokenPath);
      if (
        token &&
        (tokenPid === undefined || Number(tokenPid) === pid) &&
        /^[\w-]{32,128}$/.test(token) &&
        (await ownsListener(port, pid))
      )
        return { port, pid, token };
    } catch {}
  }
  return null;
}

export async function callCopilotDesktop<T>(
  endpoint: Endpoint,
  request: CopilotDesktopFrame,
  accept: (frame: CopilotDesktopFrame) => T | undefined,
  timeoutMs = 15_000,
  acceptRefusal?: (frame: CopilotDesktopFrame) => T | undefined
): Promise<Result<T>> {
  if (!(await ownsListener(endpoint.port, endpoint.pid)))
    return reject('unreachable', 'Copilot Desktop no longer owns its local port.', true);
  return new Promise((resolve) => {
    const url = new URL(`ws://127.0.0.1:${endpoint.port}/`);
    url.searchParams.set('token', endpoint.token);
    const ws = new WebSocket(url, {
      headers: { 'User-Agent': 'HyperNeo/CopilotDesktop' },
      followRedirects: false,
      maxPayload: 16 << 20,
      handshakeTimeout: 1500,
    });
    let sent = false;
    let settled = false;
    const timer = setTimeout(unreachable, timeoutMs);
    function finish(outcome: Result<T>) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.terminate();
      resolve(outcome);
    }
    function unreachable() {
      finish(
        sent
          ? reject(
              'unreachable',
              'Copilot Desktop did not confirm the operation. Do not replay it.'
            )
          : reject('unreachable', 'Copilot Desktop did not accept a local connection.', true)
      );
    }
    ws.once('open', () => {
      sent = true;
      ws.send(JSON.stringify(request), (error) => {
        if (error) unreachable();
      });
    });
    ws.on('error', unreachable);
    ws.once('close', unreachable);
    ws.on('message', (data) => {
      try {
        const frame = Frame.safeParse(JSON.parse(data.toString()));
        if (!frame.success) return;
        if (
          frame.data.type === 'session_message_delivery_unknown' &&
          frame.data.session_id === request.session_id
        ) {
          unreachable();
          return;
        }
        if (frame.data.type === 'error') {
          if (
            typeof request.request_id === 'string' &&
            frame.data.request_id === request.request_id &&
            (frame.data.session_id === undefined || frame.data.session_id === request.session_id)
          ) {
            const refusal = acceptRefusal?.(frame.data);
            finish(
              refusal === undefined
                ? reject('not_delivered', 'Copilot Desktop refused the operation.')
                : { ok: true, value: refusal }
            );
          } else unreachable();
          return;
        }
        const value = accept(frame.data);
        if (value !== undefined) finish({ ok: true, value });
      } catch {
        unreachable();
      }
    });
  });
}
