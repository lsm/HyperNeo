import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { hostname } from 'node:os';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { createTables, runMigrations } from '../../../packages/daemon/src/storage/schema/index.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { NeoConversationAskRepository } from '../../../packages/daemon/src/storage/repositories/neo-conversation-ask-repository.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
const path = join(run, 'data/daemon.db');
assert(!existsSync(path), 'seed only a fresh synthetic database');
mkdirSync(join(run, 'data'), { recursive: true });
mkdirSync(join(run, 'evidence'), { recursive: true });
const db = new Database(path);
try {
  runMigrations(db, () => {});
  runMigrations(db, () => {});
  createTables(db);
  const root = 'neo:10000000-0000-4000-8000-000000010781';
  db.prepare(`INSERT INTO sessions(id,title,workspace_path,created_at,last_active_at,status,config,metadata)
    VALUES (?,'Synthetic inbox proof',?,'2026-11-16T00:00:00Z','2026-11-16T00:00:00Z','active','{"queryMode":"manual"}','{}')`).run(root, run);
  const projects = new NeoRepository(db);
  projects.reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const store = new NeoAskTodoRepository(db);
  const now = Date.now();
  const ask = (id: string, title: string, topic: string | null, projectId: string | null = null) =>
    store.openMatter({ id, title, topic, sessionId: root, projectId, originMessageId: null, request: 'Synthetic inbox proof only.', createdAt: now });
  const todo = (id: string, askId: string, title: string) =>
    store.addTodo(id, askId, { title, doneWhen: 'Observed', check: null, instruction: 'Synthetic', named: null, approvedAt: now }, now);
  const card = (id: string, askId: string, text: string, todoId?: string) =>
    store.askQuestion(id, askId, { text, kind: 'yesno', options: null, multiple: false, noLabel: 'Not now', yesLabel: 'Agree', ...(todoId ? { todoId } : {}) }, now);
  const phase = process.argv[3];
  if (phase === 'standalone') {
    ask('travel', 'Synthetic trip', 'Travel');
    card('travel-card', 'travel', 'Book the synthetic trip?');
    ask('library', 'Library membership', null);
    todo('library-step', 'library', 'Renew the library card');
    db.prepare(`INSERT INTO neo_questions (id, session_id, text, kind, no_label, yes_label, created_at)
      VALUES ('standalone-card', ?, 'Keep the inbox preference?', 'yesno', 'Not now', 'Agree', ?)`).run(root, now);
  } else if (phase === 'card-wait') {
    ask('running', 'Synthetic deployment', null);
    const step = todo('running-step', 'running', 'Publish the deployment');
    const ref = { adapter: 'hyperneo', id: root };
    const sessions = new NeoTodoSessionRepository(db);
    sessions.create(step.id, { verb: 'send', ref });
    sessions.recordRef(step.id, ref, now);
    sessions.recordNudge(step.id, { since: now, nudges: 0, live: 'running', liveSince: now });
    store.updateTodo(step, { state: 'doing', startedAt: now }, now);
    card('running-card', 'running', 'Publish this deployment?', step.id);
    assert.equal(store.getTodo(step.id)?.blockedBy, 'waiting');
  } else if (phase === 'short-topics') {
    for (const [id, title] of [
      ['payments', 'Payments'],
      ['app', 'HyperNeo'],
      ['api', 'API'],
      ['generic', 'Weekend Plans'],
      ['long-a', '甲乙丙丁戊己庚'],
      ['long-b', '甲乙丙丁戊癸壬'],
    ]) assert(projects.saveProject({ id, title, summary: '', context: '' }, 0));
    const alias = db.prepare('INSERT INTO neo_project_workspaces (alias, project_id) VALUES (?, ?)');
    alias.run('repository:github.com/example/hyperneo', 'app');
    alias.run(`work:${hostname()}\u0000claude-code\u0000sender`, 'payments');
    const longTitle = 'Synthetic session request '.repeat(5).slice(0, 120);
    const legacy = '甲乙丙丁戊己A';
    for (const [i, [id, project, pick]] of [
      ['legacy', null, legacy],
      ['generic', 'generic', null],
      ['long-b', 'long-b', null],
      ['long-a', 'long-a', null],
      ['api', 'api', null],
      ['app', 'app', null],
      ['pay-primary', 'payments', null],
      ['pay-sender', null, null],
    ].entries()) {
      ask(id!, id === 'pay-sender' || id === 'legacy' ? longTitle : `Synthetic ${id} question`, pick ?? null, project ?? null);
      store.askQuestion(`waiting-${id}`, id!, { text: `Waiting ${id}?`, kind: 'yesno', options: null, multiple: false, noLabel: 'Not now', yesLabel: 'Agree' }, now + i);
    }
    store.addTodo('request', 'pay-sender', { title: 'Reply to sender', doneWhen: 'Observed', check: null, instruction: null, named: { requestFrom: 'claude-code:sender' } }, now);
    store.addTodo('unlinked-request', 'legacy', { title: 'Reply to unlinked sender', doneWhen: 'Observed', check: null, instruction: null, named: { requestFrom: 'claude-code:unlinked' } }, now);
    for (const [i, id] of ['pay-sender', 'pay-primary', 'api', 'long-b', 'long-a'].entries()) {
      const questionId = `held-${id}`;
      store.askQuestion(questionId, id, { text: `Held ${id}?`, kind: 'yesno', options: null, multiple: false, noLabel: 'Not now', yesLabel: 'Agree' }, now + i);
      assert(store.holdQuestion(questionId, true, crypto.randomUUID(), now));
    }
  } else if (phase === 'held-only') {
    ask('trip', 'Synthetic trip', 'Travel');
    card('trip-card', 'trip', 'Book the synthetic trip?');
    assert(store.holdQuestion('trip-card', true, crypto.randomUUID(), now));
  } else if (phase === 'phone-parity') {
    const day = 24 * 60 * 60 * 1000;
    const old = now - 3 * day;
    const step = (id: string, askId: string, title: string, at = old, dependsOn: string[] = []) =>
      store.addTodo(id, askId, { title, doneWhen: 'Observed', check: null, instruction: 'Synthetic', named: null, approvedAt: at, dependsOn }, at);
    const sessions = new NeoTodoSessionRepository(db);
    const live = (id: string, state: 'running' | 'queued') => {
      const ref = { adapter: 'hyperneo', id: `synthetic-${id}` };
      sessions.create(id, { verb: 'send', ref });
      sessions.recordRef(id, ref, now);
      sessions.recordNudge(id, { since: now, nudges: 0, live: state, liveSince: now });
      store.updateTodo(store.getTodo(id)!, { state: 'doing', startedAt: now }, now);
    };
    const hold = (id: string, reviewAt: number, by?: 'human' | 'agent', blockedReason?: string) =>
      store.updateTodo(store.getTodo(id)!, { state: 'blocked', blockedBy: 'held', blockedReason, hold: { heldAt: old, reviewAt, ...(by ? { by } : {}) } }, old);
    ask('cards', 'Case: two open cards', 'Home');
    card('cards-a', 'cards', 'Case card A?');
    card('cards-b', 'cards', 'Case card B?');
    ask('research', 'Case: held card and a stalled step', 'Research');
    step('research-step', 'research', 'Stalled step beside a held card');
    step('research-choice', 'research', 'Step under the held card');
    card('research-card', 'research', 'Case held card?', 'research-choice');
    assert(store.holdQuestion('research-card', true, crypto.randomUUID(), now));
    ask('reminders', 'Case: future reminders', 'Home');
    step('reminder-19', 'reminders', 'Remind me on Dec 19');
    step('reminder-22', 'reminders', 'Remind me on Dec 22');
    ask('big', 'Case: long checklist', 'Home');
    const finish = db.prepare("UPDATE neo_todos SET state = 'done', started_at = ?, finished_at = ? WHERE id = ?");
    for (let i = 0; i < 28; i++) {
      step(`big-${i}`, 'big', `New step ${i + 1}`, now);
      if (i >= 2) finish.run(now, now, `big-${i}`);
    }
    ask('paused', 'Case: paused step', 'Home');
    step('paused-step', 'paused', 'Paused step');
    hold('paused-step', now + 7 * day, 'human');
    ask('deploy', 'Case: Neo holds a step until a deploy', 'Home');
    step('deploy-step', 'deploy', 'Ship after the deploy');
    hold('deploy-step', now + 7 * day, 'agent', 'Waits for the deploy to finish');
    ask('review', 'Case: hold past its review date', 'Home');
    step('review-step', 'review', 'Hold past review date');
    hold('review-step', now - day);
    ask('after', 'Case: step after an earlier step', 'Home');
    step('first-step', 'after', 'Earlier step', now);
    step('later-step', 'after', 'Step after the earlier one', now, ['first-step']);
    ask('running', 'Case: session running', 'Home');
    step('running-step', 'running', 'Running step', now);
    live('running-step', 'running');
    ask('queued', 'Case: session queued', 'Home');
    step('queued-step', 'queued', 'Queued step', now);
    live('queued-step', 'queued');
    ask('failed', 'Case: failed step', 'Home');
    step('failed-step', 'failed', 'Failed step', old);
    store.updateTodo(store.getTodo('failed-step')!, { state: 'blocked', blockedBy: 'failure', blockedReason: 'Synthetic failure.' }, old);
    for (let i = 0; i < 12; i++) {
      ask(`filed-${i}`, `Synthetic filed outcome ${i + 1}`, 'Archive');
      store.settleMatter(store.getMatter(`filed-${i}`)!, 'done', 'Filed', now - (i + 1) * 1000);
    }
  } else {
    ask('trip', 'Synthetic trip plan', 'Travel');
    ask('tax', 'Synthetic tax filing', 'Finance');
    ask('car', 'Synthetic car service', 'Finance');
    ask('tickets', 'Synthetic railway tickets', phase === 'after' ? 'Rail Tickets' : 'Travel');
    ask('budget', 'Synthetic budget', phase === 'after' ? 'Budget Plans' : 'Finance');
    card('tickets-card', 'tickets', 'Take the morning train?');
    card('budget-card', 'budget', 'Use the revised total?');
    card('trip-card', 'trip', 'Keep the trip to one week?');
    todo('hotel', 'trip', 'Book the hotel');
    todo('bags', 'trip', 'Pack the bags');
    todo('receipts', 'tax', 'Find the receipts');
    todo('garage', 'car', 'Call the garage');
    card('hotel-card', 'trip', 'Book the hotel by the station for three nights?', 'hotel');
    card('tax-card', 'tax', 'File jointly this year?', 'receipts');
    assert(store.holdQuestion('trip-card', true, crypto.randomUUID(), now), 'the seed holds one card');
    if (phase === 'waiting-only') {
      ask('archive', 'Synthetic filed archive', 'Finance');
      store.settleMatter(store.getMatter('archive')!, 'done', 'Filed', now);
    }
    if (phase === 'late-reference') {
      const conversationId = projects.conversationId();
      assert(conversationId);
      const requestId = crypto.randomUUID();
      assert(new NeoConversationAskRepository(db).append({
        conversationId, requestId, askOrigin: { sessionId: root, messageId: requestId },
        content: 'About the held trip question',
        replyTo: { kind: 'question', id: 'trip-card', excerpt: 'Held trip question' },
      }).accepted);
    }
  }
  writeFileSync(join(run, 'evidence/seed.json'), JSON.stringify({ root, synthetic: true }, null, 2));
} finally {
  db.close();
}
console.log(`Seeded synthetic inbox: ${path}`);
