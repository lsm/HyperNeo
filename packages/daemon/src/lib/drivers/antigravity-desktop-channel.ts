import { constants } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { isProcessAlive } from '../runtime-descriptor.ts';
import { createDesktopAppConnection } from './desktop-app-connection.ts';
import { ownsListener } from './listener-owner.ts';
import type { Result } from './types.ts';
import { reject } from './work-operations.ts';

export const ANTIGRAVITY_DESKTOP_UNAVAILABLE =
  "Antigravity Desktop's control interface is unavailable on this machine.";
const SERVICE = 'exa.language_server_pb.LanguageServerService';
const Advertisement = z.object({
  pid: z.number().int().gt(1),
  httpPort: z.number().int().min(1024).max(65535),
  csrfToken: z.string().regex(/^[\w-]{16,256}$/),
});
export type AntigravityDesktopEndpoint = z.infer<typeof Advertisement>;

async function readPrivateFile(path: string): Promise<string | null> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) return null;
    const bytes = Buffer.alloc(4097);
    const { bytesRead: size } = await handle.read(bytes);
    return size < bytes.length ? bytes.toString('utf8', 0, size) : null;
  } finally {
    await handle.close();
  }
}

async function antigravityAdvertisements(home: string): Promise<AntigravityDesktopEndpoint[]> {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return [];
  const directory = join(home, '.gemini', 'antigravity', 'daemon');
  let names: string[];
  try {
    names = await readdir(directory);
  } catch {
    return [];
  }
  const advertised: AntigravityDesktopEndpoint[] = [];
  for (const name of names) {
    const port = /^hub_(\d+)\.json$/.exec(name)?.[1];
    if (!port) continue;
    try {
      const text = await readPrivateFile(join(directory, name));
      const parsed = text === null ? undefined : Advertisement.safeParse(JSON.parse(text)).data;
      if (parsed?.httpPort === Number(port) && isProcessAlive(parsed.pid)) advertised.push(parsed);
    } catch {}
  }
  return advertised;
}

export async function readAntigravityDesktopEndpoint(
  home: string
): Promise<AntigravityDesktopEndpoint | null> {
  const live: AntigravityDesktopEndpoint[] = [];
  for (const endpoint of await antigravityAdvertisements(home))
    if (await ownsListener(endpoint.httpPort, endpoint.pid)) live.push(endpoint);
  return live.length === 1 ? live[0] : null;
}

export async function antigravityDesktopControlAvailable(home: string) {
  return (await antigravityAdvertisements(home)).length > 0;
}

export function createAntigravityDesktopConnection(home: string, launcher?: string) {
  return createDesktopAppConnection(
    () => readAntigravityDesktopEndpoint(home),
    'com.google.antigravity',
    launcher
  );
}

export async function callAntigravityDesktop<Value>(
  endpoint: AntigravityDesktopEndpoint,
  method: string,
  body: Record<string, unknown>,
  schema: z.ZodType<Value>,
  timeoutMs = 10_000
): Promise<Result<Value>> {
  if (!(await ownsListener(endpoint.httpPort, endpoint.pid)))
    return reject('unreachable', ANTIGRAVITY_DESKTOP_UNAVAILABLE, true);
  let response: Response;
  try {
    response = await fetch(`http://127.0.0.1:${endpoint.httpPort}/${SERVICE}/${method}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'connect-protocol-version': '1',
        'x-codeium-csrf-token': endpoint.csrfToken,
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ECONNREFUSED')
      return reject('unreachable', ANTIGRAVITY_DESKTOP_UNAVAILABLE, true);
    return reject('unreachable', `Antigravity Desktop did not answer ${method}.`);
  }
  const reply = await response.json().catch(() => undefined);
  if (response.status === 401)
    return reject('unreachable', `Antigravity Desktop refused the ${method} credentials.`, true);
  if (response.status === 404)
    return reject('not_found', 'Antigravity Desktop conversation not found.');
  if (!response.ok)
    return reject('unreachable', `Antigravity Desktop failed ${method} (${response.status}).`);
  const parsed = schema.safeParse(reply);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : reject('unreachable', `Antigravity Desktop returned an unexpected ${method} reply.`);
}
