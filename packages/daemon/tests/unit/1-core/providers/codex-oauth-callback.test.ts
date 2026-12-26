import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnthropicToCodexBridgeProvider } from '../../../../src/lib/providers/anthropic-to-codex-bridge-provider.ts';

const root = mkdtempSync(join(tmpdir(), 'hyperneo-codex-callback-'));
afterAll(() => rm(root, { recursive: true, force: true }));

const listen = http.Server.prototype.listen;
const listenSpy = spyOn(http.Server.prototype, 'listen');
afterEach(() => listenSpy.mockRestore());

type Flow = { server: http.Server; state: string };

async function startFlow(name: string) {
  listenSpy.mockImplementation(function (this: http.Server, ...args: unknown[]) {
    return listen.call(this, 0, args[1] as () => void);
  } as typeof listen);
  const provider = new AnthropicToCodexBridgeProvider({}, join(root, name), join(root, 'codex'));
  await provider.startOAuthFlow();
  const flow = (provider as unknown as { activeOAuthFlow: Flow }).activeOAuthFlow;
  if (!flow.server.listening) await new Promise((done) => flow.server.once('listening', done));
  const { port } = flow.server.address() as AddressInfo;
  return { provider, state: flow.state, base: `http://127.0.0.1:${port}` };
}

async function settled(provider: AnthropicToCodexBridgeProvider) {
  while (provider.getSignInState() === 'waiting') await new Promise((done) => setImmediate(done));
  return provider.getSignInState();
}

describe('Codex OAuth callback', () => {
  test.each([
    ['wrong-state', () => '?state=other&code=c', 'Invalid state parameter'],
    ['no-code', (state: string) => `?state=${state}`, 'No authorization code received'],
  ])('rejects %s and fails the sign-in', async (name, query, message) => {
    const { provider, state, base } = await startFlow(name);
    const response = await fetch(`${base}/auth/callback${query(state)}`);
    expect([response.status, await response.text()]).toEqual([400, message]);
    expect(await settled(provider)).toBe('failed');
  });

  test('stores the exchanged tokens and reports them', async () => {
    const { provider, state, base } = await startFlow('success');
    const changed: unknown[] = [];
    provider.onCredentialsChanged((credentials) => {
      changed.push(credentials);
    });
    (
      provider as unknown as { exchangeCodeForTokens: () => Promise<object> }
    ).exchangeCodeForTokens = async () => ({
      access_token: 'access',
      refresh_token: 'refresh',
      expires_in: 3600,
    });
    expect((await fetch(`${base}/other`)).status).toBe(404);
    expect((await fetch(`${base}/auth/callback?state=${state}&code=c`)).status).toBe(200);
    expect(await settled(provider)).toBe('done');
    const stored = JSON.parse(await readFile(join(root, 'success', 'auth.json'), 'utf-8'));
    expect(stored.openai).toMatchObject({
      access: 'access',
      refresh: 'refresh',
      owner: 'hyperneo',
    });
    expect(changed).toMatchObject([{ type: 'oauth', accessToken: 'access' }]);
    expect(await provider.getApiKey()).toBe('access');
  });
});
