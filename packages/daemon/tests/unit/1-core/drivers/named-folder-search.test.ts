import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { neoStartPlace } from '../../../../src/lib/neo/start-place.ts';
import { bindGateway, DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { NeoConversationAskRepository } from '../../../../src/storage/repositories/neo-conversation-ask-repository.ts';
import { NeoRepository } from '../../../../src/storage/repositories/neo-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const conversationId = '10000000-0000-4000-8000-000000000003';
const sessionId = `neo:${conversationId}`;
const caller = { source: 'mcp', role: 'neo', sessionId } as const;
const picture = {
  type: 'image',
  source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(4000) },
} as const;

let dir: string;
let db: Database;
let reader: Database;
let gateway: DbGateway;
let mainReads: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'named-folder-'));
  const path = join(dir, 'synthetic.db');
  db = new Database(path);
  db.exec('PRAGMA journal_mode=WAL');
  runMigrations(db, () => {});
  createTables(db);
  new NeoRepository(db).reserveBinding({ sessionId, kind: 'neo', projectId: null });
  reader = new Database(path);
  gateway = new DbGateway(path, reader);
  bindGateway(db, gateway);
  mainReads = [];
});

afterEach(async () => {
  await gateway.close();
  reader.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function said(text: string, owner = sessionId) {
  const id = crypto.randomUUID();
  expect(
    new NeoConversationAskRepository(db).append({
      conversationId: new NeoRepository(db).conversationId(),
      requestId: id,
      askOrigin: { sessionId: owner, messageId: id },
      content: [picture, { type: 'text', text }],
    }).accepted
  ).toBe(true);
}

async function admitted(folder: string) {
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    if (sql.includes('neo_conversation_asks')) mainReads.push(sql);
    return prepare(sql);
  }) as typeof db.prepare;
  try {
    const place = await neoStartPlace({ db, machine: 'local', policy: () => 'shared-home' })(
      {
        adapter: 'synthetic',
        title: 'Task',
        message: 'Synthetic work',
        place: { machine: 'local', folder, name: 'Folder' },
      } as never,
      caller
    );
    return 'value' in place;
  } finally {
    db.prepare = prepare;
  }
}

describe('neoStartPlace with a folder the human named in chat', () => {
  test('searches the chat away from the main connection', async () => {
    said('Please work in /synthetic/named today');
    expect(await admitted('/synthetic/named')).toBe(true);
    expect(await admitted('/synthetic/never')).toBe(false);
    expect(mainReads).toEqual([]);
  });

  test('accepts only the exact path, from this session', async () => {
    said('Use /synthetic/named-longer and /synthetic/parent/child');
    said('Use /synthetic/foreign', 'neo:20000000-0000-4000-8000-000000000003');
    expect(await admitted('/synthetic/named')).toBe(false);
    expect(await admitted('/synthetic/parent')).toBe(false);
    expect(await admitted('/synthetic/foreign')).toBe(false);
    expect(await admitted('/synthetic/parent/child')).toBe(true);
  });

  test.each(['/synthetic/with "quotes"', '/synthetic/back\\slash', '/synthetic/文件夹 🙂'])(
    'finds a path that storage escapes: %s',
    async (folder) => {
      said(`Work in ${folder}, please`);
      expect(await admitted(folder)).toBe(true);
    }
  );

  test('finds a path named long ago', async () => {
    said('Work in /synthetic/old please');
    for (let index = 0; index < 120; index++) said(`Unrelated message ${index}`);
    expect(await admitted('/synthetic/old')).toBe(true);
  });
});
