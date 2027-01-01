import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTables } from '../../../../src/storage/schema/index.ts';
import { createSpaceTables } from '../../helpers/space-test-db.ts';
import { SessionRepository } from '../../../../src/storage/repositories/session-repository.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { McpEnablementRepository } from '../../../../src/storage/repositories/mcp-enablement-repository.ts';
import type { ReactiveDatabase } from '../../../../src/storage/reactive-database.ts';
import { createTestSession } from '../../../helpers/database.ts';
import {
  createSessionToolPreferenceWriter,
  type PreferenceDatabase,
  type SessionToolPreferenceWriter,
} from '../../../../src/lib/tools/write-session-tool-preferences.ts';

let db: Database;
let repo: SessionRepository;
let data: PreferenceDatabase & { mcpEnablement: McpEnablementRepository };
let write: SessionToolPreferenceWriter;
let notices: string[];
const ID = 'writer-fixture';
const current = () => repo.getSession(ID)!.config;
const frozen = {
  version: 1 as const,
  choices: {
    'mcp:browser': { selected: false, aliases: ['frozen-alias'] },
    'skill:notes': { selected: false },
  },
};
beforeEach(() => {
  db = new Database(':memory:');
  createTables(db);
  createSpaceTables(db);
  const changes = { notifyChange() {} } as unknown as ReactiveDatabase;
  repo = new SessionRepository(db);
  repo.createSession({
    ...createTestSession(ID),
    config: {
      ...createTestSession(ID).config,
      sdkToolsPreset: ['Read'],
      tools: { disabledSkills: ['wrapper', 'notes'] },
      toolSelection: structuredClone(frozen),
    },
  });
  db.prepare(
    "INSERT INTO app_mcp_servers (id,name,source_type,command,enabled) VALUES ('browser','registry-name','stdio','synthetic',0)"
  ).run();
  for (const [id, type, config] of [
    ['wrapper', 'mcp_server', { type: 'mcp_server', appMcpServerId: 'browser' }],
    ['notes', 'builtin', { type: 'builtin', commandName: 'notes' }],
  ] as const)
    db.prepare(
      "INSERT INTO skills (id,name,display_name,description,source_type,config,enabled,created_at) VALUES (?,?,?,'',?,?,0,1)"
    ).run(id, id, id, type, JSON.stringify(config));
  data = {
    gateway: gatewayFor(db),
    casSessionToolPreferences: async (...args) => repo.casSessionToolPreferences(...args),
    mcpEnablement: new McpEnablementRepository(db, changes),
  };
  notices = [];
  write = createSessionToolPreferenceWriter(data, async (id) => {
    notices.push(id);
  });
});
afterEach(() => db.close());

describe('session tool preference writer on an OXAP chat', () => {
  it('refuses tool, skill and MCP preferences before it writes', async () => {
    const OXAP = 'writer-oxap';
    const config = {
      ...createTestSession(OXAP).config,
      provider: 'anthropic-codex',
      harness: 'oxap-codex',
    } as const;
    repo.createSession({ ...createTestSession(OXAP), config });
    const before = repo.getSession(OXAP)!.config;
    for (const request of [
      { kind: 'settings', tools: {} },
      { kind: 'choice', key: 'mcp:browser', selected: true },
      { kind: 'choice', key: 'mcp:browser', selected: false },
    ] as const) {
      expect(await write(OXAP, request)).toEqual({
        ok: false,
        reason: 'harness_unsupported',
      });
    }
    expect(repo.getSession(OXAP)!.config).toEqual(before);
    expect(data.mcpEnablement.getOverride('session', OXAP, 'browser')).toBeNull();
    expect(notices).toEqual([]);
  });
});

describe('session tool preference writer', () => {
  it('saves non-choice settings while preserving saved choices, aliases and disabled IDs', async () => {
    const result = await write(ID, { kind: 'settings', tools: { useClaudeCodePreset: false } });
    expect(result.ok).toBe(true);
    expect(current().tools).toEqual({
      disabledSkills: ['wrapper', 'notes'],
      useClaudeCodePreset: false,
    });
    expect(current().toolSelection).toEqual(frozen);
    expect(current().sdkToolsPreset).toEqual(['Read']);
    expect(notices).toEqual([ID]);
  });
  it('rejects missing, closed and unsupported sessions without a notice or legacy change', async () => {
    expect(await write('missing', { kind: 'settings', tools: {} })).toEqual({
      ok: false,
      reason: 'session_not_found',
    });
    db.prepare("UPDATE sessions SET status='archived' WHERE id=?").run(ID);
    expect(await write(ID, { kind: 'choice', key: 'mcp:browser', selected: true })).toEqual({
      ok: false,
      reason: 'session_closed',
    });
    db.prepare(
      "UPDATE sessions SET status='active',config=json_set(config,'$.toolSelection.version',2) WHERE id=?"
    ).run(ID);
    expect(await write(ID, { kind: 'settings', tools: {} })).toEqual({
      ok: false,
      reason: 'selection_version_unsupported',
    });
    expect(data.mcpEnablement.getOverride('session', ID, 'browser')).toBeNull();
    expect(notices).toEqual([]);
  });
  it('refuses a concurrent override edit without overwriting either side or notifying', async () => {
    const before = current();
    data.casSessionToolPreferences = async (...args) => {
      data.mcpEnablement.setOverride('session', ID, 'browser', false);
      return repo.casSessionToolPreferences(...args);
    };
    expect(await write(ID, { kind: 'choice', key: 'mcp:browser', selected: true })).toEqual({
      ok: false,
      reason: 'superseded',
    });
    expect(current()).toEqual(before);
    expect(data.mcpEnablement.getOverride('session', ID, 'browser')?.enabled).toBe(false);
    expect(notices).toEqual([]);
  });
  it('guards a catalog definition change between planning and commit', async () => {
    const before = current();
    data.casSessionToolPreferences = async (...args) => {
      db.prepare("UPDATE app_mcp_servers SET command='new-command' WHERE id='browser'").run();
      return repo.casSessionToolPreferences(...args);
    };
    expect(await write(ID, { kind: 'choice', key: 'mcp:browser', selected: true })).toEqual({
      ok: false,
      reason: 'superseded',
    });
    expect(current()).toEqual(before);
    expect(notices).toEqual([]);
  });
});

describe('stored preference source integrity', () => {
  it('never recomputes a present but null canonical selection', async () => {
    db.prepare("UPDATE sessions SET config=json_set(config,'$.toolSelection',NULL) WHERE id=?").run(
      ID
    );
    const before = current();
    expect(await write(ID, { kind: 'choice', key: 'mcp:browser', selected: true })).toEqual({
      ok: false,
      reason: 'selection_version_unsupported',
    });
    expect(current()).toEqual(before);
    expect(data.mcpEnablement.getOverride('session', ID, 'browser')).toBeNull();
    expect(notices).toEqual([]);
  });
});

describe('retired disabled-skill writes', () => {
  it('ignores explicit disabled IDs when saving settings after definitions are deleted', async () => {
    db.prepare("DELETE FROM skills WHERE id='notes'").run();
    db.prepare("DELETE FROM app_mcp_servers WHERE id='browser'").run();

    expect(
      await write(ID, {
        kind: 'settings',
        tools: { disabledSkills: [], loadSettingSources: false },
      })
    ).toMatchObject({ ok: true, changed: false });
    expect(current().tools).toEqual({
      disabledSkills: ['wrapper', 'notes'],
      loadSettingSources: false,
    });
    expect(current().toolSelection).toEqual(frozen);

    for (const key of ['skill:notes', 'mcp:browser'] as const) {
      expect(await write(ID, { kind: 'choice', key, selected: true })).toEqual({
        ok: false,
        reason: 'missing-definition',
      });
    }
    expect(current().toolSelection).toEqual(frozen);
    expect(notices).toEqual([ID]);
  });
});
