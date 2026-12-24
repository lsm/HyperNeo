import { createHmac } from 'node:crypto';
import { InProcessTransport, MessageHub } from '@hyperneo/shared';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { GitHubEventExtension } from '../../../../src/lib/external-events/github/github-event-extension.ts';
import type {
  ExternalEvent,
  ExternalEventExtensionContext,
} from '../../../../src/lib/external-events/types.ts';
import type { Database } from '../../../../src/storage/sqlite-compat.ts';

const scope = 'sessions';
const secret = 'synthetic-secret';

describe('GitHub source settings with Space off', () => {
  let db: Database;
  let extension: GitHubEventExtension;
  let client: MessageHub;
  let transports: InProcessTransport[];
  let context: ExternalEventExtensionContext;
  let published: ExternalEvent[];
  let requested: string[];

  beforeEach(async () => {
    vi.resetModules();
    const { createTables, runMigrations } = await import('../../../../src/storage/schema/index.ts');
    const sqlite = await import('../../../../src/storage/sqlite-compat.ts');
    const { ExternalEventExtensionConfigStore } = await import(
      '../../../../src/lib/external-events/extension-config-store.ts'
    );
    const github = await import(
      '../../../../src/lib/external-events/github/github-event-extension.ts'
    );
    db = new sqlite.Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    published = [];
    requested = [];
    const config = new ExternalEventExtensionConfigStore(db);
    await config.setGlobalConfig('github', {
      source: 'github',
      globallyEnabled: true,
      capabilities: { polling: true, webhooks: true, rpcConfig: true },
    });
    context = {
      publisher: {
        publish: async (event: ExternalEvent) => {
          published.push(event);
          return { outcome: 'published' as const, eventId: event.id };
        },
      },
      config,
      onSourceConfigChanged() {},
    };
    extension = new github.GitHubEventExtension(db, 'token', {
      pollIntervalMs: 60_000,
      fetchImpl: (async (input: string) => {
        const { pathname } = new URL(input);
        requested.push(pathname);
        const body = pathname === '/user' ? { login: 'self' } : [];
        return new Response(JSON.stringify(body), { status: 200 });
      }) as unknown as typeof fetch,
    });
    transports = [...InProcessTransport.createPair()];
    client = new MessageHub();
    const server = new MessageHub();
    client.registerTransport(transports[0]);
    server.registerTransport(transports[1]);
    await Promise.all(transports.map((transport) => transport.initialize()));
    await extension.start(context);
    extension.registerRpcHandlers(server, context);
  });
  afterEach(async () => {
    await extension.stop();
    await Promise.all(transports.map((transport) => transport.close()));
    db.close();
  });

  const polledRepo = async () => {
    await extension.watchSessionRepo('acme', 'widgets');
    requested.length = 0;
    await extension.pollOnce();
    return requested.some((path) => path.startsWith('/repos/acme/widgets'));
  };
  const comment = async (login: string) => {
    extension.repo.upsertWatchedRepo({
      spaceId: scope,
      owner: 'acme',
      repo: 'widgets',
      enabled: true,
      webhookEnabled: true,
      webhookSecret: secret,
    });
    const user = { login, type: 'User' };
    const raw = JSON.stringify({
      action: 'created',
      issue: {
        number: 7,
        pull_request: { url: 'https://api.github.com/repos/acme/widgets/pulls/7' },
      },
      comment: {
        id: 70,
        body: 'synthetic',
        user,
        html_url: 'https://github.com/acme/widgets/pull/7#issuecomment-70',
      },
      repository: { name: 'widgets', owner: { login: 'acme' }, full_name: 'acme/widgets' },
      sender: user,
    });
    const digest = createHmac('sha256', secret).update(raw).digest('hex');
    return extension.routes[0].handle(
      new Request('http://localhost/webhook/github/space', {
        method: 'POST',
        headers: {
          'X-Hub-Signature-256': `sha256=${digest}`,
          'X-GitHub-Event': 'issue_comment',
          'X-GitHub-Delivery': 'synthetic-delivery',
        },
        body: raw,
      }),
      context
    );
  };

  test('polls a watched repository until the source is turned off, and again once it is on', async () => {
    expect(await polledRepo()).toBe(true);
    await client.request('space.github.disable', { spaceId: scope });
    expect(await polledRepo()).toBe(false);
    await client.request('space.github.enable', { spaceId: scope });
    expect(await polledRepo()).toBe(true);
  });

  test('publishes a webhook event only while the source is on', async () => {
    await client.request('space.github.disable', { spaceId: scope });
    expect(await (await comment('reviewer')).json()).toMatchObject({ spaces: 0 });
    expect(published).toEqual([]);
    await client.request('space.github.enable', { spaceId: scope });
    expect(await (await comment('reviewer')).json()).toMatchObject({ spaces: 1 });
    expect(published).toHaveLength(1);
  });

  test('publishes events from the token owner once their filter is turned off', async () => {
    await client.request('space.github.getTokenStatus', {});
    await comment('self');
    expect(published).toEqual([]);
    await client.request('space.github.setFilterCurrentUser', { spaceId: scope, enabled: false });
    await comment('self');
    expect(published).toHaveLength(1);
  });

  test('lists the saved settings and creates no Space table', async () => {
    await client.request('space.github.disable', { spaceId: scope });
    await client.request('space.github.setFilterCurrentUser', { spaceId: scope, enabled: false });
    expect(await client.request('space.github.listConfig', { spaceId: scope })).toEqual({
      spaceId: scope,
      source: 'github',
      enabled: false,
      settings: { pollingIntent: false, filterCurrentUser: false, watchedRepos: [] },
    });
    const spaceTables = db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name GLOB 'space*'")
      .all();
    expect(spaceTables).toEqual([]);
  });
});
