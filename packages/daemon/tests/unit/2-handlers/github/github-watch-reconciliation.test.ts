import { describe, expect, test } from 'bun:test';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema';
import { bindGateway, DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { SessionEventSubscriptionRepository } from '../../../../src/storage/repositories/session-event-subscription-repository.ts';
import { GitHubEventExtension } from '../../../../src/lib/external-events/github/github-event-extension.ts';
import {
  GitHubWatchInventory,
  reportGitHubWatchHealth,
} from '../../../../src/lib/external-events/github/github-watch-inventory.ts';
import { CodingPrLedgerRepository } from '../../../../src/lib/neo/packs/coding/pr-ledger.ts';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import { createExternalEventConfigStore } from '../../helpers/external-event-config-store';
import type { NeoAttentionEvent } from '../../../../src/lib/neo/attention/decide.ts';
import { CODING_ATTENTION_KINDS } from '../../../../src/lib/neo/packs/coding/attention.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { neoAttentionNotes } from '../../helpers/neo-attention-notes.ts';

describe('GitHub watch reconciliation', () => {
  test('startup and cycles restore subscriptions and todo-only watches', async () => {
    const db = new Database(':memory:');
    createTables(db);
    runMigrations(db, () => {});
    db.exec(
      `INSERT INTO sessions (id, title, workspace_path, status, created_at, last_active_at, config, metadata) VALUES ('owner','Owner','/tmp','active',1,1,'{}','{}')`
    );
    const subscriptions = new SessionEventSubscriptionRepository(db);
    subscriptions.upsert({
      sessionId: 'owner',
      topic: 'github/fixture/subscribed/pull_request/162.*',
    });
    db.exec(`INSERT INTO neo_matters (id,session_id,title,request,status,created_at,updated_at) VALUES ('ask','owner','Ask','Request','open',1,1);
      INSERT INTO neo_todos (id,matter_id,position,title,done_when,check_json,state,created_at,updated_at) VALUES ('todo','ask',0,'Todo','Done','{"pack":"coding","kind":"pr","params":{}}','doing',1,1);
      INSERT INTO pack_coding_todos (todo_id,repo) VALUES ('todo','fixture/todo')`);
    const inventory = new GitHubWatchInventory(db);
    const extension = new GitHubEventExtension(db, undefined, {
      pollIntervalMs: 0,
      sessionWatchRepos: () => inventory.list(),
      fetchImpl: (async () => Response.json([])) as typeof fetch,
    });
    const config = createExternalEventConfigStore(db);
    await config.setGlobalConfig('github', {
      source: 'github',
      globallyEnabled: true,
      capabilities: { polling: true },
    });
    await extension.start({
      config,
      publisher: { publish: async () => ({}) },
      onSourceConfigChanged: () => {},
    });
    try {
      expect(
        extension.repo
          .listPollingRepos()
          .map((row) => row.repo)
          .sort()
      ).toEqual(['subscribed', 'todo']);
      extension.repo.removeWatchedRepo('sessions', 'fixture', 'subscribed');
      await extension.pollOnce();
      expect(
        extension.repo
          .listPollingRepos()
          .map((row) => row.repo)
          .sort()
      ).toEqual(['subscribed', 'todo']);
      db.exec("UPDATE neo_todos SET state='done'");
      await extension.pollOnce();
      expect(extension.repo.listPollingRepos().map((row) => row.repo)).toEqual(['subscribed']);
    } finally {
      await extension.stop();
      db.close();
    }
  });
  test('inventory excludes finished work, archived subscribers, wildcards and invalid repository names', async () => {
    const db = new Database(':memory:');
    createTables(db);
    runMigrations(db, () => {});
    db.exec(`INSERT INTO sessions (id,title,workspace_path,status,created_at,last_active_at,config,metadata) VALUES ('archived','Archived','/tmp','archived',1,1,'{}','{}');
      INSERT INTO sessions (id,title,workspace_path,status,created_at,last_active_at,config,metadata) VALUES ('active','Active','/tmp','active',1,1,'{}','{}');
      INSERT INTO neo_matters (id,session_id,title,request,status,repo,created_at,updated_at) VALUES ('ask','active','Ask','Request','open','fixture/fallback',1,1)`);
    const subscriptions = new SessionEventSubscriptionRepository(db);
    subscriptions.upsert({
      sessionId: 'archived',
      topic: 'github/fixture/archived/pull_request/1.*',
    });
    const todo = db.prepare(
      `INSERT INTO neo_todos (id,matter_id,position,title,done_when,check_json,state,created_at,updated_at) VALUES (?,'ask',0,'Todo','Done',?,?,1,1)`
    );
    const fact = db.prepare('INSERT INTO pack_coding_todos (todo_id,repo) VALUES (?,?)');
    const insert = {
      run: (id: string, repo: string | null, check: string, state: string) => {
        todo.run(id, check, state);
        if (repo) fact.run(id, repo);
      },
    };
    insert.run('fallback', null, '{"pack":"coding"}', 'blocked');
    insert.run('done', 'fixture/done', '{"pack":"coding"}', 'done');
    insert.run('other', 'fixture/other', '{"pack":"lifeAdmin"}', 'todo');
    insert.run('wildcard', 'fixture/*', '{"pack":"coding"}', 'doing');
    insert.run('invalid', 'https://github.com/fixture/repo', '{"pack":"coding"}', 'doing');
    try {
      expect(await new GitHubWatchInventory(db).list()).toEqual([
        { owner: 'fixture', repo: 'fallback' },
      ]);
      db.exec("UPDATE sessions SET status='archived' WHERE id='active'");
      expect(await new GitHubWatchInventory(db).list()).toEqual([]);
      db.exec(
        "UPDATE sessions SET status='active' WHERE id='active'; UPDATE neo_matters SET status='done'"
      );
      expect(await new GitHubWatchInventory(db).list()).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('the inventory reads nothing on the main connection', async () => {
    const db = new Database(':memory:');
    createTables(db);
    runMigrations(db, () => {});
    db.exec(
      `INSERT INTO sessions (id,title,workspace_path,status,created_at,last_active_at,config,metadata) VALUES ('active','Active','/tmp','active',1,1,'{}','{}')`
    );
    new SessionEventSubscriptionRepository(db).upsert({
      sessionId: 'active',
      topic: 'github/fixture/subscribed/pull_request/1.*',
    });
    const main = {
      prepare: () => {
        throw new Error('main connection read');
      },
    } as unknown as Database;
    bindGateway(main, new DbGateway(':memory:', db));
    try {
      const inventory = new GitHubWatchInventory(main);
      expect(await inventory.list()).toEqual([{ owner: 'fixture', repo: 'subscribed' }]);
    } finally {
      db.close();
    }
  });

  test('a poll reads the watch list a fixed number of times and keeps a repository added meanwhile', async () => {
    const db = new Database(':memory:');
    createTables(db);
    runMigrations(db, () => {});
    const listed = ['one', 'two', 'three'].map((repo) => ({ owner: 'fixture', repo }));
    let reads = 0;
    let during = () => {};
    const list = async () => {
      reads++;
      during();
      return listed;
    };
    const extension = new GitHubEventExtension(db, undefined, {
      pollIntervalMs: 0,
      sessionWatchRepos: list,
      fetchImpl: (async () => Response.json([])) as unknown as typeof fetch,
    });
    const config = createExternalEventConfigStore(db);
    await config.setGlobalConfig('github', {
      source: 'github',
      globallyEnabled: true,
      capabilities: { polling: true },
    });
    await extension.start({
      config,
      publisher: { publish: async (event) => ({ outcome: 'published', eventId: event.id }) },
      onSourceConfigChanged: () => {},
    });
    const watch = (repo: string) =>
      extension.repo.upsertWatchedRepo({
        spaceId: 'sessions',
        owner: 'fixture',
        repo,
        pollingEnabled: true,
        webhookEnabled: false,
      });
    try {
      watch('stale');
      reads = 0;
      during = () => {
        if (reads === 2) watch('added');
      };
      await extension.pollOnce();
      expect(reads).toBe(2);
      expect(
        extension.repo
          .listPollingRepos()
          .map((row) => row.repo)
          .sort()
      ).toEqual(['added', 'one', 'three', 'two']);
    } finally {
      await extension.stop();
      db.close();
    }
  });

  test('the timer discovers later todos after the last watch is reaped', async () => {
    const db = new Database(':memory:');
    createTables(db);
    runMigrations(db, () => {});
    db.exec(`INSERT INTO sessions (id,title,workspace_path,status,created_at,last_active_at,config,metadata) VALUES ('owner','Owner','/tmp','active',1,1,'{}','{}');
      INSERT INTO neo_matters (id,session_id,title,request,status,created_at,updated_at) VALUES ('ask','owner','Ask','Request','open',1,1)`);
    const inventory = new GitHubWatchInventory(db);
    const extension = new GitHubEventExtension(db, undefined, {
      pollIntervalMs: 1,
      sessionWatchRepos: () => inventory.list(),
      fetchImpl: (async () => Response.json([])) as typeof fetch,
    });
    extension.repo.upsertWatchedRepo({
      spaceId: 'sessions',
      owner: 'fixture',
      repo: 'finished',
      pollingEnabled: true,
    });
    const config = createExternalEventConfigStore(db);
    await config.setGlobalConfig('github', {
      source: 'github',
      globallyEnabled: true,
      capabilities: { polling: true },
    });
    await extension.start({
      config,
      publisher: { publish: async () => ({}) },
      onSourceConfigChanged: () => {},
    });
    const waitFor = async (condition: () => boolean) => {
      const deadline = Date.now() + 2500;
      while (!condition() && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 20));
      expect(condition()).toBe(true);
    };
    try {
      await waitFor(() => extension.repo.listPollingRepos().length === 0);
      db.exec(
        `INSERT INTO neo_todos (id,matter_id,position,title,done_when,check_json,state,created_at,updated_at) VALUES ('new','ask',0,'Todo','Done','{"pack":"coding"}','todo',1,1);
        INSERT INTO pack_coding_todos (todo_id,repo) VALUES ('new','fixture/later')`
      );
      await waitFor(
        () => extension.repo.getWatchedRepo('sessions', 'fixture', 'later')?.lastPollAt != null
      );
    } finally {
      await extension.stop();
      db.close();
    }
  }, 10000);

  test('three missed polling cycles are one GitHub health digest that retires on recovery', async () => {
    const db = new Database(':memory:');
    createTables(db);
    runMigrations(db, () => {});
    createCodingPackTables(db);
    const ledger = new CodingPrLedgerRepository(db);
    const notes = neoAttentionNotes(db, new NeoAskTodoRepository(db), () => {}, [
      ...CODING_ATTENTION_KINDS,
    ]);
    const watched = new GitHubEventExtension(db).repo.upsertWatchedRepo({
      spaceId: 'sessions',
      owner: 'fixture',
      repo: 'stale',
      pollingEnabled: true,
    });
    const attend = (event: NeoAttentionEvent) => notes.tell(event, 4);
    try {
      for (const at of [1, 2])
        await reportGitHubWatchHealth(ledger, [watched], new Set(), attend, at);
      expect(notes.stuck()).toEqual([]);
      for (const at of [3, 4])
        await reportGitHubWatchHealth(ledger, [watched], new Set(), attend, at);
      expect(notes.stuck()).toEqual([
        'GitHub coverage stalled for polling:fixture/stale. Incident github-health:polling:fixture/stale:1.',
      ]);
      for (const at of [5, 6])
        await reportGitHubWatchHealth(ledger, [watched], new Set([watched.id]), attend, at);
      expect(notes.stuck()).toHaveLength(1);
      expect(notes.urgent()).toEqual([]);
    } finally {
      db.close();
    }
  });
});
