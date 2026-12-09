import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { codexSetupQuestion } from '../../../../src/lib/drivers/codex-setup-question.ts';
import { neoSystemCardCodes } from '../../../../src/lib/neo/system-cards.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

describe('the Codex setup card', () => {
  let db: Database;
  let store: NeoAskTodoRepository;
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    store = new NeoAskTodoRepository(db);
    db.prepare(
      "INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES ('neo','Neo','/tmp','2026-11-14T00:00:00.000Z','2026-11-14T00:00:00.000Z','active','{}','{}')"
    ).run();
  });
  afterEach(() => db.close());

  test('carries the codes the client renders in the human language', async () => {
    await codexSetupQuestion(store, async () => 'neo').open('setup');
    const card = store.getQuestion('setup')!;
    expect(card.cause).toBe('codex-setup');
    expect(neoSystemCardCodes(card, [])).toEqual({
      textCodes: [{ code: 'question.codexSetup', params: {} }],
      optionCodes: [
        { code: 'question.codexSetupApprove', params: {} },
        { code: 'question.codexSetupKeep', params: {} },
      ],
    });
    expect(neoSystemCardCodes({ ...card, text: 'Something else?' }, [])).toEqual({
      optionCodes: expect.any(Array),
    });
  });
});
