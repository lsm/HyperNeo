import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { MessageHub, SpaceAgent } from '@hyperneo/shared';
import {
  setupSpaceAgentV2Handlers,
  type SpaceAgentV2Deps,
} from '../../../../../space/src/rpc/space-agent-v2-handlers';
import { MIGRATED_WORKER_TEMPLATE_KEY } from '../../../../../space/src/agents/worker-long-horizon-mapper';
import { SpaceAgentRepository } from '../../../../../space/src/storage/space-agent-repository';
import { SpaceAgentReminderRepository } from '../../../../../space/src/storage/space-agent-reminder-repository';
import { SpaceLongHorizonAgentRepository } from '../../../../../space/src/storage/space-long-horizon-agent-repository';
import { SpaceAgentTemplateRepository } from '../../../../../space/src/storage/space-agent-template-repository';
import { runMigration226 } from '../../../../src/storage/schema/m226-space-agent-templates-version';
import { runMigration227 } from '../../../../src/storage/schema/m227-space-agent-template-version-seq';
import { runMigration238 } from '../../../../src/storage/schema/m238-space-agent-template-labels';
import { runMigration243 } from '../../../../../space/src/storage/schema/m243-space-agent-template-space-key';
import { runMigration246 } from '../../../../../space/src/storage/schema/m246-template-version-seq-space-key';
import { createSpaceAgentTemplatesTable } from '../../../../src/storage/schema/space-agent-templates';
import { Database } from '../../../../src/storage/sqlite-compat';
import { createSpaceTables } from '../../helpers/space-test-db';

type RequestHandler = (data: unknown, context: unknown) => Promise<unknown>;

function createMockMessageHub(): { hub: MessageHub; handlers: Map<string, RequestHandler> } {
  const handlers = new Map<string, RequestHandler>();
  const hub = {
    onRequest: mock((methodName: string, handler: RequestHandler) => {
      handlers.set(methodName, handler);
      return () => handlers.delete(methodName);
    }),
  } as unknown as MessageHub;
  return { hub, handlers };
}

function call<T>(handlers: Map<string, RequestHandler>, methodName: string, data: unknown) {
  const handler = handlers.get(methodName);
  if (!handler) throw new Error(`no handler registered for ${methodName}`);
  return handler(data, {}) as Promise<T>;
}

function insertMirror(db: Database, id: string, handle: string, displayName: string): void {
  const now = Date.now();
  db.prepare(
    `INSERT INTO space_long_horizon_agents (
       id, space_id, handle, display_name, template_key, status, instructions,
       tool_permissions_json, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    'space-1',
    handle,
    displayName,
    MIGRATED_WORKER_TEMPLATE_KEY,
    'active',
    '',
    '{}',
    now,
    now
  );
}

const SPACE_ID = 'space-1';

describe('setupSpaceAgentV2Handlers', () => {
  let db: Database;
  let agents: SpaceAgentRepository;
  let legacyAgents: SpaceLongHorizonAgentRepository;
  let reminderRepo: SpaceAgentReminderRepository;
  let removedSubscriptions: Array<{ spaceId: string; agentId: string }>;
  let refreshedSubscriptions: Array<{ spaceId: string; agentId: string }>;
  let clearedProviders: Array<{ spaceId: string; agentId: string }>;
  let seededExtras: Array<{ agentId: string; templateKey: string }>;
  let refreshResult: { success: boolean; error?: string };
  let templates: SpaceAgentTemplateRepository;
  let handlers: Map<string, RequestHandler>;
  let deps: SpaceAgentV2Deps;
  let sessions: Map<
    string,
    { type: string; context?: { spaceId?: string | null } | null; parentSessionId?: string | null }
  >;
  let published: Array<{ topic: string; payload: unknown }>;

  beforeEach(() => {
    db = new Database(':memory:');
    createSpaceTables(db);
    createSpaceAgentTemplatesTable(db);
    runMigration226(db);
    runMigration227(db);
    runMigration238(db);
    runMigration243(db);
    runMigration246(db);
    db.prepare(
      `INSERT INTO spaces (id, slug, workspace_path, name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run('space-1', 'space-1', '/tmp/space-1', 'Space One', Date.now(), Date.now());

    agents = new SpaceAgentRepository(db);
    legacyAgents = new SpaceLongHorizonAgentRepository(db);
    reminderRepo = new SpaceAgentReminderRepository(db, new SpaceAgentRepository(db));
    removedSubscriptions = [];
    refreshedSubscriptions = [];
    clearedProviders = [];
    seededExtras = [];
    refreshResult = { success: true };
    templates = new SpaceAgentTemplateRepository(db);
    sessions = new Map([
      ['session-1', { type: 'space_chat', context: { spaceId: 'space-1' } }],
      ['session-2', { type: 'space_chat', context: { spaceId: 'space-1' } }],
    ]);
    published = [];
    deps = {
      agents,
      legacyAgents,
      removeAgentSubscriptions: (spaceId, agentId) => {
        removedSubscriptions.push({ spaceId, agentId });
      },
      refreshAgentSubscriptions: (spaceId, agentId) => {
        refreshedSubscriptions.push({ spaceId, agentId });
        return refreshResult;
      },
      clearSessionProvider: async (spaceId, agentId) => {
        clearedProviders.push({ spaceId, agentId });
      },
      seedTemplateExtras: (agent, template) => {
        seededExtras.push({ agentId: agent.id, templateKey: template.key });
      },
      templates,
      reminders: reminderRepo,
      spaceExists: async (id) => id === 'space-1',
      getSession: (id) => sessions.get(id) ?? null,
      internalEventBus: {
        publish: async (topic: string, payload: unknown) => {
          published.push({ topic, payload });
        },
      } as unknown as SpaceAgentV2Deps['internalEventBus'],
    };

    const hubData = createMockMessageHub();
    handlers = hubData.handlers;
    setupSpaceAgentV2Handlers(hubData.hub, deps);
  });

  describe('registration', () => {
    test('registers the six agent methods under spaceAgentV2', () => {
      expect([...handlers.keys()].sort()).toEqual([
        'spaceAgentV2.create',
        'spaceAgentV2.delete',
        'spaceAgentV2.get',
        'spaceAgentV2.list',
        'spaceAgentV2.listReminderCounts',
        'spaceAgentV2.update',
      ]);
    });

    test('does not shadow any spaceAgent method', () => {
      for (const key of handlers.keys()) expect(key.startsWith('spaceAgentV2.')).toBe(true);
    });
  });

  describe('listReminderCounts', () => {
    async function makeAgent(displayName: string): Promise<SpaceAgent> {
      const { agent } = await call<{ agent: SpaceAgent }>(handlers, 'spaceAgentV2.create', {
        spaceId: 'space-1',
        displayName,
      });
      return agent;
    }

    function addReminder(
      agentId: string,
      status: 'active' | 'paused' | 'fired' | 'cancelled'
    ): void {
      legacyAgents.createReminder({
        spaceId: 'space-1',
        agentId,
        title: `reminder ${status}`,
        status,
        triggerType: 'at',
        runAt: Date.now() + 60_000,
      });
    }

    test('counts active reminders per owned agent', async () => {
      const first = await makeAgent('First');
      const second = await makeAgent('Second');
      addReminder(first.id, 'active');
      addReminder(first.id, 'active');
      addReminder(second.id, 'active');

      const { counts } = await call<{ counts: Record<string, number> }>(
        handlers,
        'spaceAgentV2.listReminderCounts',
        { spaceId: 'space-1' }
      );

      expect(counts[first.id]).toBe(2);
      expect(counts[second.id]).toBe(1);
    });

    test('reports zero for an agent with no reminders', async () => {
      const agent = await makeAgent('Quiet');

      const { counts } = await call<{ counts: Record<string, number> }>(
        handlers,
        'spaceAgentV2.listReminderCounts',
        { spaceId: 'space-1' }
      );

      expect(counts[agent.id]).toBe(0);
    });

    test('ignores reminders that are not active', async () => {
      const agent = await makeAgent('Mixed');
      addReminder(agent.id, 'active');
      addReminder(agent.id, 'paused');
      addReminder(agent.id, 'fired');
      addReminder(agent.id, 'cancelled');

      const { counts } = await call<{ counts: Record<string, number> }>(
        handlers,
        'spaceAgentV2.listReminderCounts',
        { spaceId: 'space-1' }
      );

      expect(counts[agent.id]).toBe(1);
    });

    test('keeps the count for an agent whose id is __proto__', async () => {
      const { agent } = await call<{ agent: SpaceAgent }>(handlers, 'spaceAgentV2.create', {
        id: '__proto__',
        spaceId: 'space-1',
        displayName: 'Proto',
      });
      addReminder(agent.id, 'active');

      const { counts } = await call<{ counts: Record<string, number> }>(
        handlers,
        'spaceAgentV2.listReminderCounts',
        { spaceId: 'space-1' }
      );

      expect(Object.hasOwn(counts, '__proto__')).toBe(true);
      expect(Object.getOwnPropertyDescriptor(counts, '__proto__')?.value).toBe(1);
    });

    test('rejects a request without a spaceId', async () => {
      await expect(call(handlers, 'spaceAgentV2.listReminderCounts', {})).rejects.toThrow(
        'spaceId is required'
      );
    });
  });

  describe('create', () => {
    test('creates an agent from a plain request', async () => {
      const { agent } = await call<{ agent: SpaceAgent }>(handlers, 'spaceAgentV2.create', {
        spaceId: 'space-1',
        displayName: 'My Agent',
      });

      expect(agent.handle).toBe('my-agent');
      expect(agent.displayName).toBe('My Agent');
      expect(agents.getById(agent.id)).not.toBeNull();
    });

    test('copies configuration from a template', async () => {
      templates.createOwned(SPACE_ID, {
        key: 'researcher.v1',
        handle: 'researcher',
        displayName: 'Researcher',
        description: 'Investigates things.',
        instructions: 'Research carefully.',
        suggestedAutonomyLevel: 3,
        tools: ['Read', 'Grep'],
      });

      const { agent } = await call<{ agent: SpaceAgent }>(handlers, 'spaceAgentV2.create', {
        spaceId: 'space-1',
        templateKey: 'researcher.v1',
      });

      expect(agent.instructions).toBe('Research carefully.');
      expect(agent.autonomyLevel).toBe(3);
      expect(agent.tools).toEqual(['Read', 'Grep']);
    });

    test('copies configuration from a built-in override owned by the Space', async () => {
      templates.createOwned(SPACE_ID, {
        key: 'worker.swe',
        handle: 'swe',
        displayName: 'Tuned SWE',
        instructions: 'Tuned SWE instructions.',
        suggestedAutonomyLevel: 1,
      });

      const { agent } = await call<{ agent: SpaceAgent }>(handlers, 'spaceAgentV2.create', {
        spaceId: 'space-1',
        templateKey: 'worker.swe',
      });

      expect(agent.instructions).toBe('Tuned SWE instructions.');
    });

    test('rejects creating from a built-in hidden in the Space', async () => {
      templates.hideBuiltInKey(SPACE_ID, 'worker.swe');

      await expect(
        call(handlers, 'spaceAgentV2.create', {
          spaceId: 'space-1',
          templateKey: 'worker.swe',
        })
      ).rejects.toThrow('Template not found: worker.swe');
    });

    test('seeds template extras for the created agent', async () => {
      templates.createOwned(SPACE_ID, {
        key: 'researcher.v1',
        handle: 'researcher',
        displayName: 'Researcher',
        instructions: 'Research carefully.',
        suggestedAutonomyLevel: 2,
      });

      const { agent } = await call<{ agent: SpaceAgent }>(handlers, 'spaceAgentV2.create', {
        spaceId: 'space-1',
        templateKey: 'researcher.v1',
      });

      expect(seededExtras).toEqual([{ agentId: agent.id, templateKey: 'researcher.v1' }]);
    });

    test('seeds nothing when no template was chosen', async () => {
      await call<{ agent: SpaceAgent }>(handlers, 'spaceAgentV2.create', {
        spaceId: 'space-1',
        displayName: 'Blank',
      });

      expect(seededExtras).toEqual([]);
    });

    test('leaves the created row disconnected from its template', async () => {
      templates.createOwned(SPACE_ID, {
        key: 'researcher.v1',
        handle: 'researcher',
        displayName: 'Researcher',
        instructions: 'Research carefully.',
        suggestedAutonomyLevel: 2,
      });

      const { agent } = await call<{ agent: SpaceAgent }>(handlers, 'spaceAgentV2.create', {
        spaceId: 'space-1',
        templateKey: 'researcher.v1',
      });
      const row = db
        .prepare(`SELECT template_key FROM space_long_horizon_agents WHERE id = ?`)
        .get(agent.id) as { template_key: string | null };

      expect(row.template_key).toBeNull();
    });

    test('a later template edit does not touch the created agent', async () => {
      templates.createOwned(SPACE_ID, {
        key: 'researcher.v1',
        handle: 'researcher',
        displayName: 'Researcher',
        instructions: 'Original.',
        suggestedAutonomyLevel: 2,
      });
      const { agent } = await call<{ agent: SpaceAgent }>(handlers, 'spaceAgentV2.create', {
        spaceId: 'space-1',
        templateKey: 'researcher.v1',
      });

      templates.casUpdateOwned(SPACE_ID, 'researcher.v1', { instructions: 'Rewritten.' });

      expect(agents.getById(agent.id)?.instructions).toBe('Original.');
    });

    test('surfaces a pipeline rejection as an error', async () => {
      await expect(
        call(handlers, 'spaceAgentV2.create', { spaceId: 'space-1', templateKey: 'missing.v1' })
      ).rejects.toThrow('Template not found: missing.v1');
    });

    test('rejects an unknown space', async () => {
      await expect(
        call(handlers, 'spaceAgentV2.create', { spaceId: 'ghost', displayName: 'X' })
      ).rejects.toThrow('Space not found: ghost');
    });

    test('requires a spaceId', async () => {
      await expect(call(handlers, 'spaceAgentV2.create', {})).rejects.toThrow(
        'spaceId is required'
      );
    });

    test('stamps the bound session with the new agent', async () => {
      const stamped: unknown[] = [];
      deps.stampProvenance = async (sessionId, provenance) => {
        stamped.push([sessionId, provenance]);
      };

      const { agent } = await call<{ agent: SpaceAgent }>(handlers, 'spaceAgentV2.create', {
        spaceId: 'space-1',
        displayName: 'First',
        sessionId: 'session-1',
      });

      expect(stamped).toEqual([
        [
          'session-1',
          { source: 'converted_session', hash: agent.id, agentId: agent.id, agentName: 'first' },
        ],
      ]);
    });

    test('rejects a session already bound to another agent', async () => {
      await call(handlers, 'spaceAgentV2.create', {
        spaceId: 'space-1',
        displayName: 'First',
        sessionId: 'session-1',
      });

      await expect(
        call(handlers, 'spaceAgentV2.create', {
          spaceId: 'space-1',
          displayName: 'Second',
          sessionId: 'session-1',
        })
      ).rejects.toThrow('already bound');
    });

    test('rejects a session from another space', async () => {
      sessions.set('foreign', { type: 'space_chat', context: { spaceId: 'space-2' } });

      await expect(
        call(handlers, 'spaceAgentV2.create', {
          spaceId: 'space-1',
          displayName: 'X',
          sessionId: 'foreign',
        })
      ).rejects.toThrow('does not belong to space');
    });

    test('rejects a duplicate display name', async () => {
      await call(handlers, 'spaceAgentV2.create', { spaceId: 'space-1', displayName: 'Taken' });

      await expect(
        call(handlers, 'spaceAgentV2.create', { spaceId: 'space-1', displayName: 'taken' })
      ).rejects.toThrow('is already used');
    });

    test('publishes spaceAgentV2.created carrying the SpaceAgent shape', async () => {
      const { agent } = await call<{ agent: SpaceAgent }>(handlers, 'spaceAgentV2.create', {
        spaceId: 'space-1',
        displayName: 'Publisher',
        tools: ['Read'],
      });

      expect(published.map((event) => event.topic)).toEqual([
        'spaceAgentV2.created',
        'spaceAgent.created',
      ]);
      const payload = published[0].payload as { spaceId: string; agent: SpaceAgent };
      expect(payload.spaceId).toBe('space-1');
      expect(payload.agent.id).toBe(agent.id);
      expect(payload.agent.tools).toEqual(['Read']);
    });

    test('mirrors creation to the legacy event so pre-V2 caches stay current', async () => {
      const { agent } = await call<{ agent: SpaceAgent }>(handlers, 'spaceAgentV2.create', {
        spaceId: 'space-1',
        displayName: 'Publisher',
        tools: ['Read'],
      });

      const legacy = published.find((event) => event.topic === 'spaceAgent.created');
      const payload = legacy?.payload as { spaceId: string; agent: { id: string } };
      expect(payload.spaceId).toBe('space-1');
      expect(payload.agent).toEqual(legacyAgents.getById(agent.id));
    });

    test('mirrors the stored legacy row, preserving fields the V2 shape cannot express', async () => {
      const existing = legacyAgents.create({
        spaceId: 'space-1',
        handle: 'legacy-made',
        displayName: 'Legacy Made',
        templateKey: 'reviewer.custom',
        toolPermissions: { mode: 'scoped', tools: ['Read'] },
      });
      published = [];

      await call(handlers, 'spaceAgentV2.update', { id: existing.id, displayName: 'Renamed' });

      const legacy = published.find((event) => event.topic === 'spaceAgent.updated');
      const payload = legacy?.payload as {
        agent: { templateKey: string | null; toolPermissions: Record<string, unknown> };
      };
      expect(payload.agent.templateKey).toBe('reviewer.custom');
      expect(payload.agent.toolPermissions).toEqual({ mode: 'scoped', tools: ['Read'] });
    });

    test('does not publish when creation is rejected', async () => {
      await expect(
        call(handlers, 'spaceAgentV2.create', { spaceId: 'ghost', displayName: 'X' })
      ).rejects.toThrow();

      expect(published).toHaveLength(0);
    });
  });

  describe('list and get', () => {
    test('list returns agents for the space only', async () => {
      agents.create({ spaceId: 'space-1', handle: 'a' });
      const { agents: listed } = await call<{ agents: SpaceAgent[] }>(
        handlers,
        'spaceAgentV2.list',
        { spaceId: 'space-1' }
      );

      expect(listed.map((a) => a.handle)).toEqual(['a']);
    });

    test('list requires a spaceId', async () => {
      await expect(call(handlers, 'spaceAgentV2.list', {})).rejects.toThrow('spaceId is required');
    });

    test('list rejects an unknown space', async () => {
      await expect(call(handlers, 'spaceAgentV2.list', { spaceId: 'ghost-space' })).rejects.toThrow(
        'Space not found: ghost-space'
      );
    });

    test('get returns the agent', async () => {
      const created = agents.create({ spaceId: 'space-1', handle: 'a' });
      const { agent } = await call<{ agent: SpaceAgent }>(handlers, 'spaceAgentV2.get', {
        id: created.id,
      });

      expect(agent.id).toBe(created.id);
    });

    test('get throws for an unknown id', async () => {
      await expect(call(handlers, 'spaceAgentV2.get', { id: 'ghost' })).rejects.toThrow(
        'Agent not found: ghost'
      );
    });
  });

  describe('rows sharing handles/names with a pre-existing row', () => {
    test('create still rejects a handle a mirror holds', async () => {
      insertMirror(db, 'mirror-1', 'mirror', 'Legacy Worker');

      await expect(
        call(handlers, 'spaceAgentV2.create', {
          spaceId: 'space-1',
          handle: 'mirror',
          displayName: 'New Agent',
        })
      ).rejects.toThrow('Handle "mirror" is already in use in this space');
    });

    test('create derives a handle around one a mirror holds', async () => {
      insertMirror(db, 'mirror-1', 'mirror-agent', 'Legacy Worker');

      const { agent } = await call<{ agent: SpaceAgent }>(handlers, 'spaceAgentV2.create', {
        spaceId: 'space-1',
        displayName: 'Mirror Agent',
      });

      expect(agent.handle).toBe('mirror-agent-2');
    });

    test('create still rejects a display name a mirror holds', async () => {
      insertMirror(db, 'mirror-1', 'mirror', 'Legacy Worker');

      await expect(
        call(handlers, 'spaceAgentV2.create', { spaceId: 'space-1', displayName: 'legacy worker' })
      ).rejects.toThrow('is already used by another agent');
    });

    test('update still rejects a display name a mirror holds', async () => {
      insertMirror(db, 'mirror-1', 'mirror', 'Legacy Worker');
      const created = agents.create({ spaceId: 'space-1', handle: 'owned' });

      await expect(
        call(handlers, 'spaceAgentV2.update', { id: created.id, displayName: 'Legacy Worker' })
      ).rejects.toThrow('is already used by another agent');
    });
  });

  describe('update', () => {
    test('archiving an agent archives its clones and then its primary session', async () => {
      const calls: unknown[] = [];
      deps.resolveClones = async (parentId, choice, action) => {
        calls.push(['clones', parentId, choice, action]);
        return null;
      };
      deps.retirePrimarySession = async (sessionId, action) => {
        calls.push(['retire', sessionId, action]);
      };
      const created = agents.create({ spaceId: 'space-1', handle: 'a', sessionId: 'primary' });

      await handlers.get('spaceAgentV2.update')!({ id: created.id, status: 'archived' });
      await handlers.get('spaceAgentV2.update')!({ id: created.id, displayName: 'B' });

      expect(calls).toEqual([
        ['clones', 'primary', 'cascade', 'archive'],
        ['retire', 'primary', 'archive'],
      ]);
    });

    test('archiving an agent asks for confirmation when a clone has commits ahead', async () => {
      const calls: unknown[] = [];
      deps.listClones = (parentId) =>
        parentId === 'primary'
          ? [{ id: 'c1', worktree: { branch: 'c', worktreePath: '/wt', mainRepoPath: '/repo' } }]
          : [];
      deps.commitsAhead = async () => ({ hasCommitsAhead: true, commits: ['abc'] }) as never;
      deps.resolveClones = async (...args) => {
        calls.push(args);
        return null;
      };
      deps.retirePrimarySession = async () => {};
      const created = agents.create({ spaceId: 'space-1', handle: 'a', sessionId: 'primary' });

      const refused = await handlers.get('spaceAgentV2.update')!({
        id: created.id,
        status: 'archived',
      });
      expect(refused).toMatchObject({ accepted: false, reason: 'requires_confirmation' });
      expect(agents.getById(created.id)?.status).toBe('active');
      expect(calls).toEqual([]);

      const { agent } = (await handlers.get('spaceAgentV2.update')!({
        id: created.id,
        status: 'archived',
        confirmed: true,
      })) as { agent: SpaceAgent };
      expect(agent.status).toBe('archived');
      expect(calls).toEqual([['primary', 'cascade', 'archive']]);
    });

    test('restoring an archived agent keeps a session the update explicitly binds', async () => {
      deps.retirePrimarySession = async () => {};
      const created = agents.create({ spaceId: 'space-1', handle: 'a', sessionId: 'primary' });
      await handlers.get('spaceAgentV2.update')!({ id: created.id, status: 'archived' });

      const { agent } = (await handlers.get('spaceAgentV2.update')!({
        id: created.id,
        status: 'active',
        sessionId: 'session-2',
      })) as { agent: SpaceAgent };

      expect(agent.sessionId).toBe('session-2');
    });

    test('restoring an archived agent drops its archived session so a fresh one is started', async () => {
      deps.retirePrimarySession = async () => {};
      const created = agents.create({ spaceId: 'space-1', handle: 'a', sessionId: 'primary' });
      await handlers.get('spaceAgentV2.update')!({ id: created.id, status: 'archived' });
      published.length = 0;

      const { agent } = (await handlers.get('spaceAgentV2.update')!({
        id: created.id,
        status: 'active',
      })) as { agent: SpaceAgent };

      expect(agent.sessionId).toBeNull();
      expect(agents.getById(created.id)?.sessionId).toBeNull();
      expect(published.filter((p) => p.topic === 'spaceAgentV2.updated')).toHaveLength(2);
    });

    test('refreshes runtime subscriptions after a successful update', async () => {
      const created = agents.create({ spaceId: 'space-1', handle: 'a' });
      await handlers.get('spaceAgentV2.update')!({ id: created.id, status: 'disabled' });
      expect(refreshedSubscriptions).toEqual([{ spaceId: 'space-1', agentId: created.id }]);
    });

    test('fails the update when the subscription refresh fails', async () => {
      const created = agents.create({ spaceId: 'space-1', handle: 'a' });
      refreshResult = { success: false, error: 'trie rebuild failed' };
      await expect(
        handlers.get('spaceAgentV2.update')!({ id: created.id, status: 'disabled' })
      ).rejects.toThrow('trie rebuild failed');
    });

    test('does not publish an updated event when the refresh fails', async () => {
      const created = agents.create({ spaceId: 'space-1', handle: 'a' });
      published.length = 0;
      refreshResult = { success: false, error: 'trie rebuild failed' };
      await expect(
        handlers.get('spaceAgentV2.update')!({ id: created.id, status: 'disabled' })
      ).rejects.toThrow();
      expect(published.filter((e) => e.topic === 'spaceAgentV2.updated')).toEqual([]);
    });

    test('clears the provider before the updated event is published', async () => {
      const created = agents.create({ spaceId: 'space-1', handle: 'a', provider: 'anthropic' });
      published.length = 0;
      clearedProviders.length = 0;
      let clearedBeforePublish = false;
      deps.clearSessionProvider = async () => {
        clearedBeforePublish =
          published.filter((e) => e.topic === 'spaceAgentV2.updated').length === 0;
      };
      await handlers.get('spaceAgentV2.update')!({ id: created.id, provider: null });
      expect(clearedBeforePublish).toBe(true);
    });

    test('clears the live session provider when provider is set to null', async () => {
      const created = agents.create({ spaceId: 'space-1', handle: 'a', provider: 'anthropic' });
      await handlers.get('spaceAgentV2.update')!({ id: created.id, provider: null });
      expect(clearedProviders).toEqual([{ spaceId: 'space-1', agentId: created.id }]);
    });

    test('does not clear the provider on unrelated updates', async () => {
      const created = agents.create({ spaceId: 'space-1', handle: 'a', provider: 'anthropic' });
      await handlers.get('spaceAgentV2.update')!({ id: created.id, instructions: 'hi' });
      expect(clearedProviders).toEqual([]);
    });

    test('applies only the supplied fields', async () => {
      const created = agents.create({
        spaceId: 'space-1',
        handle: 'a',
        instructions: 'Keep me.',
      });

      const { agent } = await call<{ agent: SpaceAgent }>(handlers, 'spaceAgentV2.update', {
        id: created.id,
        displayName: 'Renamed',
      });

      expect(agent.displayName).toBe('Renamed');
      expect(agent.instructions).toBe('Keep me.');
    });

    test('does not treat id as an updatable field', async () => {
      const created = agents.create({ spaceId: 'space-1', handle: 'a' });
      const { agent } = await call<{ agent: SpaceAgent }>(handlers, 'spaceAgentV2.update', {
        id: created.id,
        displayName: 'Renamed',
      });

      expect(agent.id).toBe(created.id);
    });

    test('throws for an unknown id', async () => {
      await expect(
        call(handlers, 'spaceAgentV2.update', { id: 'ghost', displayName: 'X' })
      ).rejects.toThrow('Agent not found: ghost');
    });

    test('publishes spaceAgentV2.updated', async () => {
      const created = agents.create({ spaceId: 'space-1', handle: 'a' });
      published = [];

      await call(handlers, 'spaceAgentV2.update', { id: created.id, displayName: 'Renamed' });

      expect(published.map((p) => p.topic)).toEqual(['spaceAgentV2.updated', 'spaceAgent.updated']);
    });

    test('requires an id', async () => {
      await expect(call(handlers, 'spaceAgentV2.update', { displayName: 'X' })).rejects.toThrow(
        'id is required'
      );
    });

    test('rejects an update whose spaceId does not match the agent', async () => {
      const created = agents.create({ spaceId: 'space-1', handle: 'a' });
      await expect(
        call(handlers, 'spaceAgentV2.update', {
          id: created.id,
          spaceId: 'space-2',
          displayName: 'Renamed',
        })
      ).rejects.toThrow('does not belong to space space-2');
      expect(agents.getById(created.id)?.displayName).toBe('a');
    });

    test('rejects setting status to disabled on a migrated worker mirror', async () => {
      insertMirror(db, 'mirror-1', 'mirror', 'Legacy Worker');
      await expect(
        call(handlers, 'spaceAgentV2.update', { id: 'mirror-1', status: 'disabled' })
      ).rejects.toThrow('cannot be set on a migrated worker agent');
      expect(agents.getById('mirror-1')?.status).toBe('active');
    });
  });

  describe('update validation through the pipeline', () => {
    test('rejects unknown tools', async () => {
      const created = agents.create({ spaceId: 'space-1', handle: 'a' });
      await expect(
        call(handlers, 'spaceAgentV2.update', { id: created.id, tools: ['NotARealTool'] })
      ).rejects.toThrow('Unknown tool');
    });

    test('rejects a duplicate display name', async () => {
      agents.create({ spaceId: 'space-1', handle: 'a', displayName: 'Taken' });
      const other = agents.create({ spaceId: 'space-1', handle: 'b', displayName: 'Other' });

      await expect(
        call(handlers, 'spaceAgentV2.update', { id: other.id, displayName: 'taken' })
      ).rejects.toThrow('already used');
    });

    test('rejects a reserved handle', async () => {
      const created = agents.create({ spaceId: 'space-1', handle: 'a' });
      await expect(
        call(handlers, 'spaceAgentV2.update', { id: created.id, handle: 'system-runtime' })
      ).rejects.toThrow('is reserved');
    });

    test('rejects a non-string provider from the payload', async () => {
      const created = agents.create({ spaceId: 'space-1', handle: 'a' });
      await expect(
        call(handlers, 'spaceAgentV2.update', { id: created.id, provider: 42 })
      ).rejects.toThrow('provider must be a string');
    });

    test('rejects an invalid thinkingLevel', async () => {
      const created = agents.create({ spaceId: 'space-1', handle: 'a' });
      await expect(
        call(handlers, 'spaceAgentV2.update', { id: created.id, thinkingLevel: 'bogus' })
      ).rejects.toThrow('Invalid thinkingLevel');
    });

    test('rejects a session that belongs to another space', async () => {
      const created = agents.create({ spaceId: 'space-1', handle: 'a' });
      sessions.set('foreign', { type: 'space_chat', context: { spaceId: 'space-2' } });

      await expect(
        call(handlers, 'spaceAgentV2.update', { id: created.id, sessionId: 'foreign' })
      ).rejects.toThrow('does not belong to space');
    });

    test('a clone of another agent session cannot be bound as a primary', async () => {
      const owner = agents.create({ spaceId: 'space-1', handle: 'owner', sessionId: 'primary' });
      const created = agents.create({ spaceId: 'space-1', handle: 'a' });
      sessions.set('clone', {
        type: 'worker',
        context: { spaceId: 'space-1' },
        parentSessionId: 'primary',
      });

      await expect(
        call(handlers, 'spaceAgentV2.update', { id: created.id, sessionId: 'clone' })
      ).rejects.toThrow('spawned session');
      expect(agents.getById(owner.id)?.sessionId).toBe('primary');
    });

    test('leaves the row untouched when a gate rejects', async () => {
      const created = agents.create({ spaceId: 'space-1', handle: 'a', instructions: 'Keep.' });
      await expect(
        call(handlers, 'spaceAgentV2.update', {
          id: created.id,
          instructions: 'Changed.',
          tools: ['NotARealTool'],
        })
      ).rejects.toThrow();

      expect(agents.getById(created.id)?.instructions).toBe('Keep.');
    });
  });

  describe('delete', () => {
    test('removes the agent', async () => {
      const created = agents.create({ spaceId: 'space-1', handle: 'a' });
      const result = await call<{ id: string }>(handlers, 'spaceAgentV2.delete', {
        id: created.id,
      });

      expect(result.id).toBe(created.id);
      expect(agents.getById(created.id)).toBeNull();
    });

    test('archives the primary session before removing the agent row', async () => {
      const retired: unknown[] = [];
      deps.retirePrimarySession = async (sessionId, action) => {
        retired.push([sessionId, action, agents.getById(created.id)?.id ?? null]);
      };
      const created = agents.create({ spaceId: 'space-1', handle: 'a', sessionId: 'primary' });

      await call(handlers, 'spaceAgentV2.delete', { id: created.id });

      expect(retired).toEqual([['primary', 'archive', created.id]]);
      expect(agents.getById(created.id)).toBeNull();
    });

    test('asks for confirmation when the primary session itself has commits ahead', async () => {
      sessions.set('primary', {
        type: 'worker',
        context: { spaceId: 'space-1' },
        worktree: { branch: 'p', worktreePath: '/wt-p', mainRepoPath: '/repo' },
      } as never);
      deps.commitsAhead = async () => ({ hasCommitsAhead: true, commits: ['abc'] }) as never;
      const retired: unknown[] = [];
      deps.retirePrimarySession = async (...args) => {
        retired.push(args);
      };
      const created = agents.create({ spaceId: 'space-1', handle: 'a', sessionId: 'primary' });

      const refused = await call(handlers, 'spaceAgentV2.delete', { id: created.id });
      expect(refused).toMatchObject({ accepted: false, reason: 'requires_confirmation' });
      expect(agents.getById(created.id)).not.toBeNull();
      expect(retired).toEqual([]);

      const archived = await handlers.get('spaceAgentV2.update')!({
        id: created.id,
        status: 'archived',
      });
      expect(archived).toMatchObject({ accepted: false, reason: 'requires_confirmation' });

      await call(handlers, 'spaceAgentV2.delete', { id: created.id, confirmed: true });
      expect(retired).toEqual([['primary', 'delete']]);
    });

    test('tells the commits check which branches are deleted together', async () => {
      sessions.set('primary', {
        type: 'worker',
        context: { spaceId: 'space-1' },
        worktree: { branch: 'session/p', worktreePath: '/wt-p', mainRepoPath: '/repo' },
      } as never);
      deps.listClones = (parentId) =>
        parentId === 'primary'
          ? [
              {
                id: 'c1',
                worktree: { branch: 'session/c', worktreePath: '/wt-c', mainRepoPath: '/repo' },
              },
            ]
          : [];
      const seen: unknown[] = [];
      deps.commitsAhead = async (worktree, alsoDeleting) => {
        seen.push([worktree.branch, alsoDeleting]);
        return { hasCommitsAhead: false, commits: [] } as never;
      };
      deps.resolveClones = async () => null;
      deps.retirePrimarySession = async () => {};
      const created = agents.create({ spaceId: 'space-1', handle: 'a', sessionId: 'primary' });

      await call(handlers, 'spaceAgentV2.delete', { id: created.id, children: 'cascade' });

      expect(seen).toEqual([
        ['session/p', ['session/p', 'session/c']],
        ['session/c', ['session/p', 'session/c']],
      ]);
    });

    test('offers the clone choice before the commits confirmation and gates the chosen scope', async () => {
      sessions.set('primary', {
        type: 'worker',
        context: { spaceId: 'space-1' },
        worktree: { branch: 'p', worktreePath: '/wt-p', mainRepoPath: '/repo' },
      } as never);
      deps.listClones = (parentId) =>
        parentId === 'primary' ? [{ id: 'c1', title: 'Clone one' }] : [];
      deps.commitsAhead = async () => ({ hasCommitsAhead: true, commits: ['abc'] }) as never;
      const cloneCalls: unknown[] = [];
      deps.resolveClones = async (...args) => {
        cloneCalls.push(args);
        return null;
      };
      deps.retirePrimarySession = async () => {};
      const created = agents.create({ spaceId: 'space-1', handle: 'a', sessionId: 'primary' });

      const first = await call(handlers, 'spaceAgentV2.delete', { id: created.id });
      expect(first).toEqual({
        accepted: false,
        reason: 'has_clones',
        clones: [{ id: 'c1', title: 'Clone one' }],
      });

      const second = await call(handlers, 'spaceAgentV2.delete', {
        id: created.id,
        children: 'flatten',
      });
      expect(second).toMatchObject({ accepted: false, reason: 'requires_confirmation' });
      expect(cloneCalls).toEqual([]);

      await call(handlers, 'spaceAgentV2.delete', {
        id: created.id,
        children: 'flatten',
        confirmed: true,
      });
      expect(cloneCalls).toEqual([['primary', 'flatten', 'delete']]);
      expect(agents.getById(created.id)).toBeNull();
    });

    test('archiving with a rebind gates the session being bound', async () => {
      sessions.set('other', {
        type: 'worker',
        context: { spaceId: 'space-1' },
        worktree: { branch: 'o', worktreePath: '/wt-o', mainRepoPath: '/repo' },
      } as never);
      deps.commitsAhead = async () => ({ hasCommitsAhead: true, commits: ['abc'] }) as never;
      deps.retirePrimarySession = async () => {};
      const created = agents.create({ spaceId: 'space-1', handle: 'a' });

      const refused = await handlers.get('spaceAgentV2.update')!({
        id: created.id,
        status: 'archived',
        sessionId: 'other',
      });
      expect(refused).toMatchObject({ accepted: false, reason: 'requires_confirmation' });
      expect(agents.getById(created.id)?.status).toBe('active');
    });

    test('keeps the agent when retiring its session fails', async () => {
      deps.retirePrimarySession = async () => {
        throw new Error('disk full');
      };
      const created = agents.create({ spaceId: 'space-1', handle: 'a', sessionId: 'primary' });

      await expect(call(handlers, 'spaceAgentV2.delete', { id: created.id })).rejects.toThrow(
        'disk full'
      );
      expect(agents.getById(created.id)).not.toBeNull();
    });

    test('a confirmed delete deletes the primary session and cascades delete to clones', async () => {
      const retired: unknown[] = [];
      const cloneCalls: unknown[] = [];
      deps.retirePrimarySession = async (sessionId, action) => {
        retired.push([sessionId, action]);
      };
      deps.resolveClones = async (parentId, choice, action) => {
        cloneCalls.push([parentId, choice, action]);
        return null;
      };
      const created = agents.create({ spaceId: 'space-1', handle: 'a', sessionId: 'primary' });

      await call(handlers, 'spaceAgentV2.delete', {
        id: created.id,
        children: 'cascade',
        confirmed: true,
      });

      expect(cloneCalls).toEqual([['primary', 'cascade', 'delete']]);
      expect(retired).toEqual([['primary', 'delete']]);
    });

    test('an agent with clones needs a choice before it is removed', async () => {
      const calls: unknown[] = [];
      deps.resolveClones = async (parentId, choice, action) => {
        calls.push([parentId, choice, action]);
        return choice
          ? null
          : { accepted: false, reason: 'has_clones', clones: [{ id: 'c1', title: 'Clone' }] };
      };
      const created = agents.create({ spaceId: 'space-1', handle: 'a', sessionId: 'primary' });

      const refused = await call<{ accepted: boolean }>(handlers, 'spaceAgentV2.delete', {
        id: created.id,
      });
      expect(refused).toMatchObject({ accepted: false, reason: 'has_clones' });
      expect(agents.getById(created.id)).not.toBeNull();

      const result = await call<{ id: string }>(handlers, 'spaceAgentV2.delete', {
        id: created.id,
        children: 'flatten',
      });
      expect(result.id).toBe(created.id);
      expect(agents.getById(created.id)).toBeNull();
      expect(calls).toEqual([
        ['primary', undefined, 'archive'],
        ['primary', 'flatten', 'archive'],
      ]);
    });

    test('a cascade delete asks for confirmation when a clone has commits ahead', async () => {
      deps.resolveClones = async () => null;
      deps.listClones = (parentId) =>
        parentId === 'primary'
          ? [
              {
                id: 'c1',
                worktree: {
                  isWorktree: true,
                  worktreePath: '/wt',
                  mainRepoPath: '/r',
                  branch: 'b',
                },
              },
            ]
          : [];
      deps.commitsAhead = async () => ({
        hasCommitsAhead: true,
        commits: [{ hash: 'h', message: 'm', author: 'a', date: 'd' }],
        baseBranch: 'main',
      });
      const created = agents.create({ spaceId: 'space-1', handle: 'a', sessionId: 'primary' });

      const refused = await call<{ accepted: boolean; reason: string }>(
        handlers,
        'spaceAgentV2.delete',
        {
          id: created.id,
          children: 'cascade',
        }
      );
      expect(refused).toMatchObject({ accepted: false, reason: 'requires_confirmation' });
      expect(agents.getById(created.id)).not.toBeNull();

      const result = await call<{ id: string }>(handlers, 'spaceAgentV2.delete', {
        id: created.id,
        children: 'cascade',
        confirmed: true,
      });
      expect(result.id).toBe(created.id);
    });

    test('throws for an unknown id rather than silently succeeding', async () => {
      await expect(call(handlers, 'spaceAgentV2.delete', { id: 'ghost' })).rejects.toThrow(
        'Agent not found: ghost'
      );
    });

    test('rejects a delete whose spaceId does not match the agent', async () => {
      const created = agents.create({ spaceId: 'space-1', handle: 'a' });
      await expect(
        call(handlers, 'spaceAgentV2.delete', { id: created.id, spaceId: 'space-2' })
      ).rejects.toThrow('does not belong to space space-2');
      expect(agents.getById(created.id)).not.toBeNull();
    });

    test('deletes an agent even when a workflow node names it', async () => {
      const created = agents.create({ spaceId: 'space-1', handle: 'referenced' });
      const now = Date.now();
      db.prepare(
        `INSERT INTO space_workflows (id, space_id, name, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`
      ).run('wf-1', 'space-1', 'Release Flow', now, now);
      db.prepare(
        `INSERT INTO space_workflow_nodes (id, workflow_id, name, config, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run('node-1', 'wf-1', 'Worker', JSON.stringify({ agentId: created.id }), now, now);

      await call(handlers, 'spaceAgentV2.delete', { id: created.id });

      expect(agents.getById(created.id)).toBeNull();
    });

    test('removes the agent event subscriptions before announcing the delete', async () => {
      const created = agents.create({ spaceId: 'space-1', handle: 'a' });
      published = [];

      await call(handlers, 'spaceAgentV2.delete', { id: created.id });

      expect(removedSubscriptions).toEqual([{ spaceId: 'space-1', agentId: created.id }]);
    });

    test('publishes spaceAgentV2.deleted with the agent space', async () => {
      const created = agents.create({ spaceId: 'space-1', handle: 'a' });
      published = [];

      await call(handlers, 'spaceAgentV2.delete', { id: created.id });

      expect(published.map((event) => event.topic)).toEqual([
        'spaceAgentV2.deleted',
        'spaceAgent.deleted',
      ]);
      for (const event of published) {
        expect(event.payload).toMatchObject({ spaceId: 'space-1', agentId: created.id });
      }
    });
  });
});
