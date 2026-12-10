import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import {
  type NeoTurnEffects,
  neoTurnEffects,
} from '../../../packages/daemon/src/lib/neo/attention/turn-beat.ts';
import { gatewayFor } from '../../../packages/daemon/src/storage/db-gateway/db-gateway.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoPublicationRepository } from '../../../packages/daemon/src/storage/repositories/neo-publication-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

const [run, sessionId] = process.argv.slice(2);
assert(run && sessionId, 'usage: overdue-cards-seed.ts <run-dir> <neo-session-id>');
const log = readFileSync(`${run}/daemon.log`, 'utf8');
assert(log.includes('HyperNeo Test Server') && log.includes(`Database: ${run}/data/daemon.db`));
const db = new Database(`${run}/data/daemon.db`);
db.exec('PRAGMA busy_timeout = 10000');
const now = Date.now();
const since = now - 25 * 3_600_000;
const messageId = '10000000-0000-4000-8000-000000000004';
try {
  const store = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  const gateway = gatewayFor(db);
  const turns = neoTurnEffects(
    store,
    gateway.run.bind(gateway),
    {
      posted: () => false,
      post: async (publicationId, cardQuestionId, { status, statusCodes }) =>
        new NeoPublicationRepository(db).append(
          {
            conversationId: sessionId.slice('neo:'.length),
            publicationId,
            shortText: status,
            textCodes: statusCodes,
            fullText: status,
            links: [],
          },
          undefined,
          { cardQuestionId }
        ).accepted,
    },
    sessions
  );
  const matter = (id: string, title: string) =>
    store.openMatter({
      id,
      sessionId,
      projectId: null,
      originMessageId: null,
      title,
      request: 'Synthetic work',
      createdAt: since,
    });
  const step = (id: string, askId: string, title: string) =>
    store.addTodo(
      id,
      askId,
      { title, doneWhen: 'Shipped', check: null, named: null, instruction: 'Go', approvedAt: since },
      since
    );
  const escalate = (entry: Parameters<NeoTurnEffects['escalate']>[0]) => turns.escalate(entry, now);

  matter('stuck-matter', 'Photo backup');
  store.updateTodo(
    step('stuck-step', 'stuck-matter', 'Move the photos to the new disk'),
    { state: 'blocked', blockedBy: 'environment', blockedReason: 'the backup disk is not mounted.' },
    since
  );
  escalate({ id: 'stuck-step', title: 'Move the photos to the new disk', since, reason: 'environment' });

  matter('human-matter', 'Package release');
  store.updateTodo(
    step('human-step', 'human-matter', 'Publish the package'),
    { state: 'doing', startedAt: since, report: 'Blocked (needs_human): sign in to the registry.' },
    since
  );
  sessions.recordNudge('human-step', {
    since,
    nudges: 0,
    blockerReport: { id: 'human-report', dispatchId: 'human-dispatch', at: since, triagedAt: since },
  });
  escalate({ id: 'human-step', title: 'Publish the package', since, reason: 'idle_worker' });

  matter('finished-matter', 'Cache layer');
  store.updateTodo(
    step('finished-step', 'finished-matter', 'Build the cache'),
    { state: 'done', finishedAt: since },
    since
  );
  escalate({
    id: 'finished-matter',
    askId: 'finished-matter',
    title: 'Cache layer',
    since,
    reason: 'ask_finished',
  });

  escalate({
    id: messageId,
    sessionId,
    title: 'Is the cache ready for the demo?',
    since,
    reason: 'message_unanswered',
  });

  matter('stored-matter', 'Older work');
  step('stored-step', 'stored-matter', 'Stored step');
  store.askQuestion(
    'stored-card',
    'stored-matter',
    {
      text: 'Neo has not moved "Stored step" for a day: it failed. What should happen to it?',
      kind: 'reply',
      options: null,
      multiple: false,
      noLabel: null,
      yesLabel: null,
      todos: [],
      cause: 'neo_turn_overdue:stored-step',
    },
    now
  );

  assert(
    await turns.raise({ id: 'stored-step', title: 'Stored step', since, reason: 'failed' }, 'stored-card')
  );

  const attached = (id: string) => store.listQuestions(id)[0]!.id;
  const standalone = db
    .prepare('SELECT id FROM neo_questions WHERE session_id = ?')
    .get(sessionId) as { id: string };
  const cards = {
    stuck: attached('stuck-matter'),
    human: attached('human-matter'),
    finished: attached('finished-matter'),
    message: standalone.id,
    stored: 'stored-card',
  };
  writeFileSync(`${run}/evidence/overdue-cards.json`, JSON.stringify(cards, null, 2));
  console.log(JSON.stringify(cards));
} finally {
  db.close();
}
