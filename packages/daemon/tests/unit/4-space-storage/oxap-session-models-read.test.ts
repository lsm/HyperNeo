import { describe, expect, test } from 'bun:test';
import { Database } from '../../../src/storage/sqlite-compat.ts';
import { gatewayFor } from '../../../src/storage/db-gateway/db-gateway.ts';
import { oxapSessionModelReads } from '../../../src/storage/repositories/oxap-session-models-read.ts';

describe('gatewayFor(db).call', () => {
  test('lists each distinct model saved on chats of one OXAP harness', async () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, config TEXT)');
    const insert = db.prepare('INSERT INTO sessions (id, config) VALUES (?, ?)');
    insert.run('a', JSON.stringify({ harness: 'oxap-copilot', model: 'claude-haiku-4.5' }));
    insert.run('b', JSON.stringify({ harness: 'oxap-copilot', model: 'claude-haiku-4.5' }));
    insert.run('c', JSON.stringify({ harness: 'oxap-copilot', model: 'gpt-5' }));
    insert.run('d', JSON.stringify({ harness: 'oxap-codex', model: 'gpt-5.5' }));
    insert.run('e', JSON.stringify({ harness: 'oxap-copilot' }));
    insert.run('f', '{');
    const models = await gatewayFor(db).call(oxapSessionModelReads, 'models', 'oxap-copilot');
    expect(models.sort()).toEqual(['claude-haiku-4.5', 'gpt-5']);
  });
});
