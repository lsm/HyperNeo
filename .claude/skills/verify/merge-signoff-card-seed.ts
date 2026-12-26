import { createHash } from 'node:crypto';
import { bindGateway, DbGateway } from '../../../packages/daemon/src/storage/db-gateway/db-gateway.ts';
import { askMergeSignoff, refreshMergePreview } from '../../../packages/daemon/src/lib/neo/packs/coding/refresh-merge-preview.ts';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { codingMergeCardPolicy } from '../../../packages/daemon/src/lib/neo/packs/coding/merge-card.ts';
import { comparisonKey } from '../../../packages/daemon/src/lib/neo/packs/coding/merge-signoff.ts';
import { CodingTodoPrRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/todo-prs.ts';

const [run, sessionId] = process.argv.slice(2);
assert(run && sessionId, 'usage: merge-signoff-card-seed.ts <run-dir> <neo-session-id>');
const log = readFileSync(`${run}/daemon.log`, 'utf8');
assert(log.includes('HyperNeo Test Server') && log.includes(`Database: ${run}/data/daemon.db`));
const db = new Database(`${run}/data/daemon.db`);
db.exec('PRAGMA busy_timeout = 10000');
const head = 'a'.repeat(40);
const host = process.argv[4] === 'enterprise' ? 'git.example.org' : 'github.com';
process.env.GH_HOST = host;
const api = host === 'github.com' ? 'https://api.github.com/' : 'https://' + host + '/api/v3/';
const url = 'https://' + host + '/synthetic/merge/pull/7';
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
  const prs = new CodingTodoPrRepository(db);
  prs.record(todo.id,
    [{ url, state: 'OPEN', checks: 'passing', review: 'approved', head }], now);
  const base = 'repos/synthetic/merge/git';
  const tree = 'c'.repeat(40);
  const sha = 'b'.repeat(40);
  function stub(endpoint: string, value: object) {
    writeFileSync(run + '/' + endpoint.split('/').at(-1), JSON.stringify({
      url: api + base + '/' + endpoint, ...value,
    }));
  }
  const entries = ['old.png', 'new.png'].map(path => {
    const bytes = readFileSync(run + '/' + path);
    const id = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
    stub('blobs/' + id, {sha: id, encoding: 'base64', size: bytes.length, content: bytes.toString('base64')});
    return {path, mode: '100644', type: 'blob', size: bytes.length, sha: id};
  });
  const extra = Array.from({length: 5}, (_, i) => 'old' + i + '.png');
  entries.push(...extra.map(path => ({ ...entries[0], path })));
  stub('commits/' + sha, {sha, tree: {sha: tree}});
  stub('trees/' + tree, {sha: tree, truncated: false, tree: entries});
  writeFileSync(run + '/bin/gh', [
    '#!/bin/bash', 'cd "$(dirname "$0")/.."',
    'echo "$*" >> evidence/gh.log',
    'if [[ "$1 $2 $3" == "pr view ' + url + '" ]]; then cat live.json; exit; fi',
    '[[ "$3" == "' + host + '" ]] || exit 1',
    '[[ "$4" =~ ^repos/synthetic/merge/git/(trees|commits|blobs)/[a-f0-9]{40}$ ]] || exit 1',
    'if [[ "$4" == */blobs/' + entries[1].sha + ' && ! -f recovered ]]; then exit 1; fi',
    'cat "${4##*/}"', '',
  ].join('\n'));
  const root = 'https://' + host + '/synthetic/merge/raw/' + sha;
  const body = [
    'Improve contrast on the [Save button](https://example.org/change).', 'Verified: Checked [both layouts](https://example.org/run).',
    '| Before | After |', '|---|---|',
    '| <img src="' + root + '/old.png?raw=true"> | ![New](' + root + '/new.png) |',
    '![Logo](' + root + '/missing.png)',
    'Agent: synthetic',
  ].join('\n');
  const request = (description: string, path = 'App/Views/Home.swift') => askMergeSignoff(db, url, {
    ok: true, body: description, head, state: 'OPEN', draft: false, mergeable: 'MERGEABLE', passingCommitStatus: true,
    requiredCi: { head, green: true, count: 3 }, threads: { head, unresolved: 0 },
    reviews: [], files: [path], labels: ['human-merge'],
  }, { mergePolicy: 'review_bot' });
  for (const description of ['', '![Before](' + root + '/old.png)']) {
    assert.equal(await request(description), 'screenshots');
    assert.equal(store.listQuestions(ask.id).length, 0);
  }
  assert.equal(await request(body), 'capture_failed');
  assert.equal(store.listQuestions(ask.id).length, 0);
  for (const path of ['app/src/main/java/app/ui/Home.kt', 'app/src/main/res/layout/home.xml']) {
    assert.equal(await request('', path), 'screenshots');
    assert.equal(store.listQuestions(ask.id).length, 0);
  }
  writeFileSync(run + '/recovered', '');
  const example = '[Before](' + root + '/old.png)';
  for (const code of ['`' + example + '`', '```md\n' + example + '\n```', '~~~\n' + example + '\n~~~']) {
    assert.equal(await request(code + '\n[After](' + root + '/new.png)'), 'screenshots');
    assert.equal(store.listQuestions(ask.id).length, 0);
  }
  console.log('Inline and fenced examples: 0 cards.');
  for (const headers of ['After | After', 'Before | Before', 'Home | Settings']) {
    assert.equal(await request(body.replace('Before | After', headers)), 'screenshots');
    assert.equal(store.listQuestions(ask.id).length, 0);
  }
  for (const model of ['Models/Review.swift', 'Models/Overview.kt']) {
    assert.equal(await request('', model), true);
  }
  const [textCard] = store.listQuestions(ask.id);
  assert.equal(textCard.state, 'open');
  console.log('Model-only changes: sign-off allowed without screenshots.');
  const grouped = extra.map(path => `[Before](${root}/${path})`).concat(body).join('\n');
  assert.equal(await request(grouped), true);
  const active = () => store.listQuestions(ask.id).find(q => q.state === 'open')!;
  const original = active();
  assert.equal(await request(grouped + '\nUpdated description'), true);
  assert.equal(active().id, original.id);
  assert.equal(await request(body), true);
  assert.equal(store.getQuestion(original.id)?.state, 'retired');
  assert.equal(active().artifacts?.length, 2);
  const signed = active();
  const check = codingMergeCardPolicy(prs, {kind:'answer', question:signed});
  assert(check?.kind === 'verify');
  const publish = (body: string) => writeFileSync(run + '/live.json', JSON.stringify({url, headRefOid: head, state: 'OPEN', body}));
  publish(body.replace('new.png', 'different.png'));
  assert.equal((await check.verify())?.retire, true);
  publish(body);
  assert.equal(await check.verify(), null);
  db.prepare("UPDATE neo_questions SET state='answered', answered_by='button', answer=? WHERE id=?").run(JSON.stringify('Merge'), signed.id);
  assert.equal(prs.mergeConsent(url, head, comparisonKey(url, body)), true);
  assert.equal(prs.mergeConsent(url, head, comparisonKey(url, grouped)), undefined);
  assert.equal(prs.mergeConsent(url, head, comparisonKey(url, '')), undefined);
  console.log('Same head: changed previews rejected before and after signing.');
  assert.equal(await request(grouped), true);
  assert.equal(await request(''), 'screenshots');
  assert.equal(active(), undefined);
  assert.equal(await request(grouped), true);
  const legacy = active();
  assert.equal(legacy.artifacts?.length, 6);
  assert.equal(legacy.artifacts?.at(-1)?.title, 'After — new.png');
  console.log('Six Before links followed by After: 6 previews including After.');
  db.prepare('UPDATE neo_questions SET artifacts_json = ?, retire_when_json = ? WHERE id = ?')
    .run(JSON.stringify(legacy.artifacts?.slice(0, 1)), JSON.stringify({
      ...legacy.retireWhen, params: { urls: [url], head },
    }), legacy.id);
  const blob = root.replace('/raw/', '/blob/');
  const links = body.replace(/\| <img.*\|/, `| [Before](${blob}/old.png?raw=true) | [After](${blob}/new.png?raw=true) |`);
  publish(links);
  assert.equal(await request(links, 'app/src/main/java/app/ui/Home.kt'), true);
  assert.equal(store.getQuestion(legacy.id)?.state, 'retired');
  const [card] = store.listQuestions(ask.id).filter(q => q.state === 'open');
  assert.deepEqual(card.artifacts?.map(file => file.title), ['Before — old.png', 'After — new.png']);
  assert.equal(await refreshMergePreview(db, url, head, body), false);
  console.log('Swift, Android UI and layout without screenshots: 0 cards. Plain links: 1 card, 2 attachments.');
  assert.equal(store.listQuestions(ask.id).filter(q => q.state === 'open').length, 1);
  assert.equal(card.document, 'Improve contrast on the Save button.\nVerified: Checked both layouts.');
  writeFileSync(`${run}/evidence/merge-signoff-card.json`, JSON.stringify({ questionId: card.id, url }, null, 2));
  console.log(card.id);
} finally {
  await gateway.close();
  db.close();
}
