import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnthropicToCodexBridgeProvider } from '../../../../src/lib/providers/anthropic-to-codex-bridge-provider.ts';

const root = mkdtempSync(join(tmpdir(), 'hyperneo-codex-callback-'));
afterAll(() => rm(root, { recursive: true, force: true }));

let restoreListen: () => void;
beforeEach(() => {
  const spy = spyOn(http.Server.prototype, 'listen').mockImplementation(function (
    this: http.Server
  ) {
    return this;
  });
  restoreListen = () => spy.mockRestore();
});
afterEach(() => restoreListen());

type Flow = { server: http.Server; state: string };

async function startFlow(name: string) {
  const provider = new AnthropicToCodexBridgeProvider({}, join(root, name), join(root, 'codex'));
  await provider.startOAuthFlow();
  const { server, state } = (provider as unknown as { activeOAuthFlow: Flow }).activeOAuthFlow;
  const visit = (url: string) => {
    const reply: [number?, string?] = [];
    server.emit(
      'request',
      { url },
      {
        writeHead: (status: number) => {
          reply[0] = status;
        },
        end: (body: string) => {
          reply[1] = body;
        },
      }
    );
    return reply;
  };
  return { provider, state, visit };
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
    const { provider, state, visit } = await startFlow(name);
    expect(visit(`/auth/callback${query(state)}`)).toEqual([400, message]);
    expect(await settled(provider)).toBe('failed');
  });

  test('stores the exchanged tokens and reports them', async () => {
    const { provider, state, visit } = await startFlow('success');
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
    expect(visit('/other')).toEqual([404, 'Not found']);
    expect(visit(`/auth/callback?state=${state}&code=c`)[0]).toBe(200);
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

describe('Codex login import', () => {
  test('takes the API key when the Codex file also holds an OAuth login', async () => {
    const codexDir = join(root, 'both');
    await mkdir(codexDir);
    await writeFile(
      join(codexDir, 'auth.json'),
      JSON.stringify({ OPENAI_API_KEY: 'from-api-key', tokens: { access_token: 'from-oauth' } })
    );
    const provider = new AnthropicToCodexBridgeProvider({}, join(root, 'imported'), codexDir);
    expect(await provider.getCredentials()).toEqual({ type: 'api_key', apiKey: 'from-api-key' });
  });
});
