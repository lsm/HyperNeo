import { readFile } from 'node:fs/promises';
import { createConnection, Socket } from 'node:net';
import { join } from 'node:path';
import { addAbortSignal, type Duplex } from 'node:stream';

export const WINDOWS_DESKTOP_OFFLINE = 'Open HyperNeo Desktop on this PC.';

export function connectDesktopHost(dataDir: string, signal?: AbortSignal): Duplex {
  const endpoint = join(dataDir, 'desktop/control');
  if (process.platform !== 'win32')
    return createConnection({
      path: process.platform === 'darwin' ? endpoint + '.sock' : endpoint,
      signal,
    });
  const client = new Socket();
  if (signal) addAbortSignal(signal, client);
  void readFile(endpoint, { encoding: 'utf8', signal })
    .then((id) => {
      if (client.destroyed) return;
      if (!/^[0-9a-f]{32}$/.test(id)) throw new Error('Invalid desktop control endpoint');
      const options = { path: String.raw`\\.\pipe\hyperneo-control-${id}`, signal };
      client.connect(options);
    })
    .catch((error) => client.destroy(error));
  return client;
}
