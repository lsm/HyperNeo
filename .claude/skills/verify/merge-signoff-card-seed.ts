import { createHash } from 'node:crypto';
import { bindGateway, DbGateway } from '../../../packages/daemon/src/storage/db-gateway/db-gateway.ts';
import { refreshMergePreview } from '../../../packages/daemon/src/lib/neo/packs/coding/refresh-merge-preview.ts';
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
assert.equal(process.env.HOME, run + '/home');
assert.equal(process.env.NODE_ENV, 'test');
const gateway = new DbGateway(run + '/data/daemon.db', null);
bindGateway(db, gateway);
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
  const base = 'repos/synthetic/merge/git';
  const tree = 'c'.repeat(40);
  const sha = 'b'.repeat(40);
  function stub(endpoint: string, value: object) {
    writeFileSync(run + '/' + endpoint.split('/').at(-1), JSON.stringify({
      url: 'https://api.github.com/' + base + '/' + endpoint, ...value,
    }));
  }
  const entries = ['old.png', 'new.png'].map(path => {
    const bytes = readFileSync(run + '/' + path);
    const id = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
    stub('blobs/' + id, {sha: id, encoding: 'base64', size: bytes.length, content: bytes.toString('base64')});
    return {path, mode: '100644', type: 'blob', size: bytes.length, sha: id};
  });
  stub('commits/' + sha, {sha, tree: {sha: tree}});
  stub('trees/' + tree, {sha: tree, truncated: false, tree: entries});
  writeFileSync(run + '/bin/gh', [
    '#!/bin/bash', 'cd "$(dirname "$0")/.."',
    'echo "$*" >> evidence/gh.log',
    '[[ "$4" =~ ^repos/synthetic/merge/git/(trees|commits|blobs)/[a-f0-9]{40}$ ]] || exit 1',
    'if [[ "$4" == */blobs/' + entries[1].sha + ' && ! -f recovered ]]; then exit 1; fi',
    'cat "${4##*/}"', '',
  ].join('\n'));
  const root = 'https://github.com/synthetic/merge/blob/' + sha;
  const body = [
    'Improve contrast on the [Save button](https://example.org/change).', 'Verified: Checked [both layouts](https://example.org/run).',
    '| Before | After |', '|---|---|',
    '| <img src="' + root + '/old.png?raw=true"> | ![New](' + root + '/new.png) |',
    'Agent: synthetic',
  ].join('\n');
  const card = openHumanCard(store, codingMergeSignoffId(url, head), ask.id, codingMergeSignoffCard(url, {
    ok: true, body, head, state: 'OPEN', draft: false, mergeable: 'MERGEABLE', passingCommitStatus: true,
    requiredCi: { head, green: true, count: 3 }, threads: { head, unresolved: 0 },
    reviews: [], files: [], labels: ['human-merge'],
  }, { todoId: todo.id }, { mergePolicy: 'review_bot' }), now);
  const refresh = () => refreshMergePreview(db, url, head, body);
  const titles = () => store.getQuestion(card.id)?.artifacts?.map(file => file.title);
  assert.equal(await refresh(), true);
  assert.deepEqual(titles(), ['Before — old.png']);
  writeFileSync(run + '/recovered', '');
  assert.equal(await refresh(), true);
  assert.deepEqual(titles(), ['Before — old.png', 'After — new.png']);
  assert.equal(await refresh(), false);
  assert.equal(store.listQuestions(ask.id).length, 1);
  assert.equal(card.document, 'Improve contrast on the Save button.\nVerified: Checked both layouts.');
  writeFileSync(`${run}/evidence/merge-signoff-card.json`, JSON.stringify({ questionId: card.id, url }, null, 2));
  console.log(card.id);
} finally {
  await gateway.close();
  db.close();
}
