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
      { kind: 'skills', disabledSkills: [] },
      { kind: 'choice', key: 'mcp:browser', selected: true },
      { kind: 'choice', key: 'mcp:browser', selected: false },
    ] as const) {
      expect(await write(OXAP, request, { disabledSkills: [] })).toEqual({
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
  it('stores a multi-skill save with canonical choices and preserves aliases/native settings', async () => {
    const tools = { disabledSkills: [], useClaudeCodePreset: false };
    const result = await write(ID, { kind: 'skills', disabledSkills: [] }, tools);
    expect(result.ok).toBe(true);
    expect(current().tools).toEqual(tools);
    expect(current().toolSelection?.choices).toEqual({
      'mcp:browser': { selected: true, aliases: ['frozen-alias'] },
      'skill:notes': { selected: true, aliases: [] },
    });
    expect(current().sdkToolsPreset).toEqual(['Read']);
    expect(notices).toEqual([ID]);
  });
  it('rejects missing, closed and unsupported sessions without a notice or legacy change', async () => {
    expect(await write('missing', { kind: 'skills', disabledSkills: [] }, {})).toEqual({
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
    expect(await write(ID, { kind: 'skills', disabledSkills: [] }, {})).toEqual({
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
    expect(await write(ID, { kind: 'skills', disabledSkills: [] }, { disabledSkills: [] })).toEqual(
      { ok: false, reason: 'superseded' }
    );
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

describe('disabled-skill request authority', () => {
  it('preserves omitted disabled skills and applies an explicit empty list', async () => {
    const before = structuredClone(current().toolSelection);
    expect((await write(ID, { kind: 'skills' }, { useClaudeCodePreset: false })).ok).toBe(true);
    expect(current().tools?.disabledSkills).toEqual(['wrapper', 'notes']);
    expect(current().toolSelection).toEqual(before);
    expect(
      (await write(ID, { kind: 'skills', disabledSkills: [] }, { disabledSkills: [] })).ok
    ).toBe(true);
    expect(current().tools?.disabledSkills).toEqual([]);
    expect(current().toolSelection?.choices['skill:notes']?.selected).toBe(true);
  });
  it('persists the list even without tools and supports a disable/re-enable round trip', async () => {
    const priorTools = {
      disabledSkills: [],
      useClaudeCodePreset: false,
      loadSettingSources: false,
    };
    db.prepare('UPDATE sessions SET config=? WHERE id=?').run(
      JSON.stringify({ ...current(), tools: priorTools }),
      ID
    );
    expect((await write(ID, { kind: 'skills', disabledSkills: ['notes'] })).ok).toBe(true);
    expect(current().tools).toEqual({ ...priorTools, disabledSkills: ['notes'] });
    expect(current().toolSelection?.choices['skill:notes']?.selected).toBe(false);
    expect((await write(ID, { kind: 'skills', disabledSkills: [] })).ok).toBe(true);
    expect(current().tools).toEqual(priorTools);
    expect(current().toolSelection?.choices['skill:notes']?.selected).toBe(true);
    expect(current().sdkToolsPreset).toEqual(['Read']);
  });
  it('uses request IDs when supplied tools has a conflicting list', async () => {
    expect(
      (
        await write(
          ID,
          { kind: 'skills', disabledSkills: ['notes'] },
          { disabledSkills: ['wrapper'], useClaudeCodePreset: false }
        )
      ).ok
    ).toBe(true);
    expect(current().tools).toEqual({ disabledSkills: ['notes'], useClaudeCodePreset: false });
    expect(current().toolSelection?.choices['mcp:browser']?.selected).toBe(true);
    expect(current().toolSelection?.choices['skill:notes']?.selected).toBe(false);
    expect(
      (await write(ID, { kind: 'skills', disabledSkills: [] }, { disabledSkills: ['notes'] })).ok
    ).toBe(true);
    expect(current().tools?.disabledSkills).toEqual([]);
    expect(current().toolSelection?.choices['skill:notes']?.selected).toBe(true);
  });
  it('leaves skill vetoes unchanged on a choice request even if optional settings supplies another list', async () => {
    const before = current().tools?.disabledSkills;
    expect(
      (
        await write(
          ID,
          { kind: 'choice', key: 'mcp:browser', selected: true },
          { disabledSkills: [], useClaudeCodePreset: false }
        )
      ).ok
    ).toBe(true);
    expect(current().tools).toEqual({ disabledSkills: before, useClaudeCodePreset: false });
    expect(current().toolSelection?.choices['skill:notes']?.selected).toBe(false);
  });
});
