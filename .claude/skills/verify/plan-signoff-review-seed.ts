import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { bindGateway, DbGateway } from '../../../packages/daemon/src/storage/db-gateway/db-gateway.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { openDaemonCard } from '../../../packages/daemon/src/lib/neo/daemon-card-write.ts';
import {
  neoPlanSubject,
  neoRecordedPlanFacts,
  planNeoSignoffCard,
} from '../../../packages/daemon/src/lib/neo/todo-follow-up.ts';

const [run, sessionId] = process.argv.slice(2);
assert(run && sessionId, 'usage: plan-signoff-review-seed.ts <run-dir> <neo-session-id>');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HYPERNEO_DATA_DIR, `${run}/data`);
const log = readFileSync(`${run}/daemon.log`, 'utf8');
assert(log.includes('HyperNeo Test Server') && log.includes(`Database: ${run}/data/daemon.db`));
const db = new Database(`${run}/data/daemon.db`);
db.exec('PRAGMA busy_timeout = 10000');
const gateway = new DbGateway(`${run}/data/daemon.db`, null);
bindGateway(db, gateway);
const head = 'a'.repeat(40);
const url = 'https://github.com/synthetic/design/pull/7';
const now = Date.now();
const reviewModule = new URL(
  '../../../packages/daemon/src/lib/neo/packs/coding/signoff-review.ts',
  import.meta.url
);
try {
  const store = new NeoAskTodoRepository(db);
  const ask = store.openMatter({ id: 'design-ask', sessionId, projectId: null, originMessageId: null,
    title: 'Expiry design', request: 'Design key expiry', createdAt: now });
  const todo = store.addTodo('design-plan', ask.id, {
    title: 'Design key expiry', doneWhen: 'Design PR merges', instruction: 'Write the design',
    check: { pack: 'coding', kind: 'pr_merged', params: { urls: [url] } },
    named: null, plan: true, deliveryScope: 'design', approvedAt: now,
  }, now);
  const merge = {
    ok: true as const, head, body: 'Design.\n\nAgent: claude-opus-5-5 (effort: high) via Claude',
    state: 'OPEN', draft: false, mergeable: 'MERGEABLE', passingCommitStatus: true,
    requiredCi: { head, green: true, count: 12 }, threads: { head, unresolved: 0 },
    reviews: [{ login: 'review-bot[bot]', type: 'Bot', head, state: 'APPROVED',
      body: 'Approved.\n\nEngine `claude-code` (glm-5.3) · Reviewed commit `aaaaaaa`' }],
    files: ['docs/design/expiry.md'], labels: [],
  };
  const review = existsSync(reviewModule)
    ? (await import(reviewModule.href)).codingSignoffReview(merge, { reviewBot: 'review-bot' })
    : undefined;
  const facts = { ...neoRecordedPlanFacts(todo, [todo], []), subject: neoPlanSubject(todo, [], head) };
  const draft = planNeoSignoffCard(facts, {
    kind: 'planSignoff',
    retireWhen: { pack: 'coding', kind: 'pr_merged', params: { urls: [url], head } },
    design: `[Design at the checked revision](https://github.com/synthetic/design/tree/${head})`,
  }, false, review);
  assert(draft, 'the production writer drafts a design sign-off card');
  const card = openDaemonCard(store, 'design-signoff', ask.id, draft, now);
  writeFileSync(`${run}/evidence/plan-signoff-review-card.json`,
    JSON.stringify({ questionId: card.id, text: card.text, subject: card.subject }, null, 2));
  console.log(card.id);
} finally {
  await gateway.close();
  db.close();
}
