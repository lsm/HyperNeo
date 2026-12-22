import { readFile } from 'node:fs/promises';
import { createConnection, Socket } from 'node:net';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';

export function connectDesktopHost(dataDir: string, signal?: AbortSignal): Duplex {
  const endpoint = join(dataDir, 'desktop/control');
  if (process.platform !== 'win32')
    return createConnection({
      path: process.platform === 'darwin' ? endpoint + '.sock' : endpoint,
      signal,
    });
  const client = new Socket({ signal });
  void readFile(endpoint, 'utf8')
    .then((id) => {
      if (client.destroyed) return;
      if (!/^[0-9a-f]{32}$/.test(id)) throw new Error('Invalid desktop control endpoint');
      client.connect({ path: String.raw`\\.\pipe\hyperneo-control-${id}` });
    })
    .catch((error) => client.destroy(error));
  return client;
}
