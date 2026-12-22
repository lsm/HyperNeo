import type { Socket } from 'node:net';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function fixtureEndpoint(root: string) {
  if (process.platform === 'darwin') return join(root, 'desktop/control.sock');
  const endpoint = join(root, 'desktop/control');
  if (process.platform !== 'win32') return endpoint;
  const id = randomBytes(16).toString('hex');
  writeFileSync(endpoint, id);
  return String.raw`\\.\pipe\hyperneo-control-${id}`;
}

export function answerBuild(connection: Socket) {
  if (process.platform === 'darwin') return connection.end();
  connection.once('data', () =>
    connection.end(
      JSON.stringify({ ok: true, result: { version: '1', commit: 'a'.repeat(40) } }) + '\n'
    )
  );
}
