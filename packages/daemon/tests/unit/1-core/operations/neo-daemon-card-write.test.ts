import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { openDaemonCard } from '../../../../src/lib/neo/daemon-card-write.ts';
import { choiceCard, openHumanCard } from '../../../../src/lib/neo/human-card.ts';
import { CODING_MERGE_SIGNOFF } from '../../../../src/lib/neo/packs/coding/merge-signoff-text.ts';
import { neoSystemCardPacks } from '../../../../src/lib/neo/packs/system-cards.ts';
import { NEO_RULE_PROPOSAL } from '../../../../src/lib/neo/rule-proposal-text.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

describe('daemon card writes', () => {
  let db: Database;
  let store: NeoAskTodoRepository;
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    store = new NeoAskTodoRepository(db);
    store.openMatter({
      id: 'matter',
      projectId: null,
      sessionId: 'neo',
      originMessageId: null,
      title: 'Cards',
      request: 'Cards',
      createdAt: 1,
    });
  });
  afterEach(() => db.close());
  const card = choiceCard('Go on?', ['Go on']);

  describe('openDaemonCard', () => {
    test.each([undefined, 'made-up-kind', CODING_MERGE_SIGNOFF, 'toString'])(
      'writes no card of kind %s, which the table does not list',
      (cause) => {
        expect(() => openDaemonCard(store, 'q', 'matter', { ...card, cause }, 2)).toThrow(
          'system card table'
        );
        expect(store.getQuestion('q')).toBeNull();
      }
    );

    test('writes a listed kind, and a pack kind when its pack is named', () => {
      openDaemonCard(store, 'core', 'matter', { ...card, cause: NEO_RULE_PROPOSAL }, 2);
      const merge = { ...card, cause: CODING_MERGE_SIGNOFF };
      openDaemonCard(store, 'pack', 'matter', merge, 2, neoSystemCardPacks);
      expect(store.getQuestion('core')).toMatchObject({ state: 'open', cause: NEO_RULE_PROPOSAL });
      expect(store.getQuestion('pack')).toMatchObject({
        state: 'open',
        cause: CODING_MERGE_SIGNOFF,
      });
    });
  });

  describe('openHumanCard', () => {
    test('a question Neo or a worker asks needs no listed kind', () => {
      openHumanCard(store, 'neo', 'matter', card, 2);
      expect(store.getQuestion('neo')).toMatchObject({ state: 'open', text: 'Go on?' });
    });
  });
});
