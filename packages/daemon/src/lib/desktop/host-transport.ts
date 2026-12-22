import { createConnection } from 'node:net';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';

export function connectDesktopHost(dataDir: string, signal?: AbortSignal): Duplex {
  return createConnection({ path: join(dataDir, 'desktop/control.sock'), signal });
}
