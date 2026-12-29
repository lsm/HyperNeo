import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, () => {
      const address = server.address();
      if (!address || typeof address === 'string') return reject(new Error('No port'));
      server.close(() => resolve(address.port));
    });
  });
}

async function untilListening(child: ChildProcess, port: number): Promise<void> {
  let output = '';
  child.stdout?.on('data', (data) => (output += data));
  child.stderr?.on('data', (data) => (output += data));
  const deadline = Date.now() + 40000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Server exited early\n${output}`);
    const up = await fetch(`http://127.0.0.1:${port}/setup`, { method: 'HEAD' }).then(
      () => true,
      () => false
    );
    if (up) {
      expect(output).toContain('Production server running!');
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Server did not start\n${output}`);
}

describe('CLI server routes', () => {
  let child: ChildProcess;
  let root: string;
  let port: number;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'cli-relay-enroll-'));
    port = await freePort();
    child = spawn(
      'bun',
      ['run', join(__dirname, '../main.ts'), '--port', String(port), '--workspace', root],
      {
        env: {
          PATH: process.env.PATH,
          HOME: join(root, 'home'),
          TMPDIR: process.env.TMPDIR,
          NODE_ENV: 'test',
          HYPERNEO_SPACE: 'on',
          HYPERNEO_DATA_DIR: join(root, 'data'),
          DB_PATH: join(root, 'data', 'daemon.db'),
        },
        stdio: 'pipe',
      }
    );
    await untilListening(child, port);
  }, 60000);

  afterAll(() => {
    child?.kill('SIGKILL');
    rmSync(root, { recursive: true, force: true });
  });

  test('POST /relay/enroll reaches the Relay enrollment handler', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/relay/enroll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: expect.any(String) });
  });

  test.each([
    ['/neo-peer/pair', { code: 'unknown-invitation' }, 'invalid_invite'],
    [
      '/neo-peer/message',
      { requestId: 'f7442ce0-4357-4ac0-ad53-e604c57f12d4', content: 'Hello' },
      'invalid_credential',
    ],
  ])('POST %s reaches the Neo peer authorization check', async (path, body, error) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error });
  });

  test('POST /webhook/github/space reaches the GitHub webhook handler', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/webhook/github/space`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'synthetic-delivery',
        'x-hub-signature-256': `sha256=${'0'.repeat(64)}`,
      },
      body: '{}',
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Invalid signature' });
  });
});
