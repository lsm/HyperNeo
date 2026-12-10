import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { openHumanCard } from '../../../packages/daemon/src/lib/neo/human-card.ts';
import {
  codingMergeSignoffCard,
  codingMergeSignoffId,
} from '../../../packages/daemon/src/lib/neo/packs/coding/merge-signoff.ts';
import { CodingTodoPrRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/todo-prs.ts';

const [run, sessionId] = process.argv.slice(2);
assert(run && sessionId, 'usage: merge-signoff-card-seed.ts <run-dir> <neo-session-id>');
const log = readFileSync(`${run}/daemon.log`, 'utf8');
assert(log.includes('HyperNeo Test Server') && log.includes(`Database: ${run}/data/daemon.db`));
const db = new Database(`${run}/data/daemon.db`);
db.exec('PRAGMA busy_timeout = 10000');
const head = 'a'.repeat(40);
const url = 'https://github.com/synthetic/merge/pull/7';
const now = Date.now();
try {
  const store = new NeoAskTodoRepository(db);
  const ask = store.openMatter({ id: 'signoff-ask', sessionId, projectId: null, originMessageId: null,
    title: 'Synthetic sign-off', request: 'Ship', createdAt: now });
  const todo = store.addTodo('signoff-todo', ask.id, { title: 'Synthetic change', instruction: 'Build',
    named: null, doneWhen: 'Merged', check: { pack: 'coding', kind: 'pr_merged', params: { urls: [url] } } }, now);
  store.updateTodo(todo, { state: 'doing' }, now);
  new CodingTodoPrRepository(db).record(todo.id,
    [{ url, state: 'OPEN', checks: 'passing', review: 'approved', head }], now);
  const card = openHumanCard(store, codingMergeSignoffId(url, head), ask.id, codingMergeSignoffCard(url, {
    ok: true, head, state: 'OPEN', draft: false, mergeable: 'MERGEABLE', passingCommitStatus: true,
    requiredCi: { head, green: true, count: 3 }, threads: { head, unresolved: 0 },
    reviews: [], files: [], labels: ['human-merge'],
  }, { todoId: todo.id }, { mergePolicy: 'review_bot' }), now);
  writeFileSync(`${run}/evidence/merge-signoff-card.json`, JSON.stringify({ questionId: card.id, url }, null, 2));
  console.log(card.id);
} finally {
  db.close();
}
