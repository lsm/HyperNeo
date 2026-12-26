import {
  migrationAppliedAt,
  NEO_PLAN_SIGNOFF_ROLLOUT,
} from '../../../../storage/schema/migration-marker-time.ts';
import { NeoAskTodoRepository } from '../../../../storage/repositories/neo-ask-todo-repository.ts';
import {
  codingMergeSigned,
  currentMergeSignoff,
  codingMergeSignoffWaiting,
} from './merge-signoff.ts';
import { NeoTrackerMirrorRepository } from '../../../../storage/repositories/neo-tracker-mirror.ts';
import { NEO_TRACKER_FAILURE_LIMIT } from '../../tracker-mirror-plan.ts';
import { listPackPreferences } from '../../preference-operations.ts';
import { codingApprovalUrl } from './pr-approved.ts';
import { CodingStageFactsRepository } from './stage-facts.ts';
import {
  codingReviewedDoneWhen,
  codingReviewedParams,
  codingReviewedResult,
  type CodingReview,
} from './pr-reviewed.ts';
import { CodingDeliveryFactsRepository } from './delivery-facts.ts';
import { gatewayFor } from '../../../../storage/db-gateway/db-gateway.ts';
import { defineRepositoryOp } from '../../../../storage/db-gateway/db-op.ts';
import type { NeoRefState, NeoRefStateReader } from './ask-prs.ts';
import type { WorkRef } from '../../../drivers/types.ts';
import type { NeoTodo, NeoTodoCheck } from '@hyperneo/shared/types/neo-ask';
import { neoWorkPrVerdict, type NeoWorkPr } from '@hyperneo/shared/types/neo-snapshot';
import type { Database } from '../../../../storage/sqlite-compat.ts';
import { parsePrUrl } from '../../../github/parse-pr-url.ts';
import { codingLinkIsComment } from './link-exists.ts';
import { codingPrKey } from './pr-key.ts';
import { readTurnUrls } from '../../../../storage/hyperneo-turn-facts-read.ts';
import { codingPrStillChased } from './pr-sweep.ts';
import { codingCanonicalRepo } from './watched-repos.ts';
import { CodingTurnPrRepository, readCodingTurnFacts } from './turn-prs.ts';
import { codingNamedPrKeys } from './turn-owner.ts';
import type {
  NeoTodoCheckPeer,
  NeoTodoCheckResult,
  NeoTodoFactJudge,
  NeoPackStuck,
  NeoTodoPack,
} from '../../pack-contract.ts';
import { CodingPrLedgerRepository, type CodingPrState } from './pr-ledger.ts';
import { planCodingPrStall } from './review-stall.ts';
import { readCodingWaitLimits } from './wait-limits.ts';
import { readCodingPrComments } from './review-stall-worker.ts';
import { neoStatusLine, type NeoStatusLine } from '../../status-codes.ts';
import { createCodingPackTables } from './schema/coding-tables.ts';
import { neoRepositoryIdentity } from '../../project-mirror.ts';
import type { NeoTodoRepositoryDraft, NeoTodoPolicyScope } from '../../pack-contract.ts';
import type { NeoWorkPrReader } from './work-prs.ts';

export type CodingMergeConsent = boolean | 'withdrawn' | undefined;
export type CodingTrackerFacts = {
  mirrored: { repo: string; on: boolean }[];
  todos: { askId: string; todoId: string; repo: string | null }[];
};
type CodingStuckTodo = { id: string; waitsFor?: string[] };
const todosOfPr = (match = '') => `SELECT todo_id AS todoId FROM pack_coding_todo_prs
  WHERE instr(lower(prs_json), ?1) > 0
    AND EXISTS (SELECT 1 FROM json_each(prs_json) pr
      WHERE lower(json_extract(pr.value, '$.url')) = ?1 ${match})`;

export class CodingTodoPrRepository {
  readonly stageFacts: CodingStageFactsRepository;
  readonly deliveryFacts: CodingDeliveryFactsRepository;
  readonly turnPrs: CodingTurnPrRepository;

  constructor(private readonly db: Database) {
    this.stageFacts = new CodingStageFactsRepository(db);
    this.deliveryFacts = new CodingDeliveryFactsRepository(db);
    this.turnPrs = new CodingTurnPrRepository(db);
  }

  write(method: 'record', ...args: Parameters<CodingTodoPrRepository['record']>): Promise<void> {
    return gatewayFor(this.db).run(codingTodoPrWrites, { method, args }) as Promise<void>;
  }

  urls(todoId: string): string[] {
    return this.turnPrs.ownedPrs(todoId);
  }

  trackerFacts(askIds: readonly string[]): CodingTrackerFacts {
    const mirrored = listPackPreferences(this.db, 'coding').flatMap(({ key, scope, value }) =>
      key === 'mirror_issues' && scope.kind === 'repo'
        ? [{ repo: scope.key, on: value === true }]
        : []
    );
    if (!mirrored.some(({ on }) => on)) return { mirrored, todos: [] };
    const todos = this.rows<CodingTrackerFacts['todos'][number]>(
      `SELECT t.matter_id AS askId, t.id AS todoId, COALESCE(p.repo, a.repo) AS repo
         FROM neo_todos t
         LEFT JOIN neo_matters a ON a.id = t.matter_id
         LEFT JOIN pack_coding_todos p ON p.todo_id = t.id
        WHERE t.matter_id IN (SELECT value FROM json_each(?))
        ORDER BY t.position, t.created_at, t.rowid`,
      JSON.stringify(askIds)
    );
    return { mirrored, todos };
  }

  readTrackerFacts(askIds: readonly string[]): Promise<CodingTrackerFacts> {
    return gatewayFor(this.db).call(codingTodoPrReads, 'trackerFacts', askIds);
  }

  place(scope: NeoTodoPolicyScope): CodingTodoPlace {
    const repo = (sql: string, id: string | undefined) =>
      id ? ((this.db.prepare(sql).get(id) as { repo: string | null } | null)?.repo ?? null) : null;
    const ask = repo('SELECT repo FROM neo_matters WHERE id = ?', scope.ask?.id);
    const peers = scope.ask
      ? (
          this.db
            .prepare(`SELECT DISTINCT p.repo FROM pack_coding_todos p
              JOIN neo_todos t ON t.id = p.todo_id WHERE t.matter_id = ? AND p.repo <> ''`)
            .all(scope.ask.id) as { repo: string }[]
        ).map((peer) => peer.repo)
      : [];
    if (!('todo' in scope)) return { ask, peers };
    const todo = repo('SELECT repo FROM pack_coding_todos WHERE todo_id = ?', scope.todo?.id);
    return { ask, peers, todo, start: scope.start };
  }

  linked(todoId: string, url: string) {
    return this.urls(todoId).includes(codingPrKey(url) ?? url);
  }

  linkedIssues(url: string, todoId?: string): string[][] {
    const pr = parsePrUrl(url)!;
    if (pr.host !== 'github.com') return [];
    const preferences = listPackPreferences(this.db, 'coding');
    if (
      !preferences.some(
        (preference) =>
          preference.key === 'mirror_issues' &&
          preference.scope.kind === 'repo' &&
          preference.value === true
      )
    )
      return [];
    const facts = new NeoTrackerMirrorRepository(this.db).facts();
    return facts.todos
      .filter(
        (todo) =>
          (!todoId || todo.id === todoId) &&
          todo.check?.pack === 'coding' &&
          !['done', 'removed'].includes(todo.state) &&
          facts.asks.some((ask) => ask.id === todo.askId && ask.status === 'open')
      )
      .flatMap((todo) => {
        const rows = facts.mirrors.filter(
          (row) =>
            row.tracker === 'github-issues' &&
            (row.ownerKind === 'todo' ? row.ownerId === todo.id : row.ownerId === todo.askId)
        );
        const own = rows.find((row) => row.ownerKind === 'todo');
        if (!own) return [];
        const enabled =
          preferences.find(
            (preference) =>
              preference.key === 'mirror_issues' &&
              preference.scope.kind === 'repo' &&
              neoRepositoryIdentity(preference.scope.key)
                ?.slice('repository:'.length)
                .replace(/^github\.com\//, '') === own.home.toLowerCase()
          )?.value === true;
        if (!enabled) return [];
        const refs = rows.flatMap((row) => row.ref ?? []);
        if (!refs.length && (own.failures >= NEO_TRACKER_FAILURE_LIMIT || own.state === 'closed'))
          return [];
        if (!this.linked(todo.id, url)) return [];
        return [refs];
      });
  }

  prs(todoId: string): NeoWorkPr[] {
    const row = this.db
      .prepare('SELECT prs_json AS prs FROM pack_coding_todo_prs WHERE todo_id = ?')
      .get(todoId) as { prs: string } | null;
    return row ? (JSON.parse(row.prs) as NeoWorkPr[]) : [];
  }

  private rows<Row>(sql: string, ...args: (string | null)[]): Row[] {
    return this.db.prepare(sql).all(...args) as Row[];
  }

  mergeCardReceipts(url: string, head: string) {
    const open = `AND json_extract(pr.value, '$.head') = ?2
      AND json_extract(pr.value, '$.state') = 'OPEN'`;
    return this.rows<{ askId: string; todoId: string }>(
      `SELECT t.matter_id AS askId, t.id AS todoId FROM neo_todos t
         CROSS JOIN neo_matters a ON a.id = t.matter_id AND a.status = 'open'
         JOIN pack_coding_stage_heads h ON h.url = ?1 AND h.head = ?2
        WHERE t.id IN (${todosOfPr(open)}) AND +t.state IN ('todo', 'doing', 'blocked')
        ORDER BY t.id`,
      url,
      head
    );
  }

  mergePreviewOwner(url: string, head: string, preview: number | string) {
    const { card } = currentMergeSignoff(
      new NeoAskTodoRepository(this.db),
      url,
      head,
      typeof preview === 'string' ? preview : undefined
    );
    const scopes = this.mergeCardReceipts(url, head);
    const owner = scopes[0]?.askId;
    if (!owner || scopes.some((row) => row.askId !== owner)) return null;
    if (typeof preview === 'string') return card ? null : owner;
    return card?.askId === owner &&
      card.state === 'open' &&
      card.retireWhen?.params.comparison === false &&
      (card.artifacts?.length ?? 0) < preview
      ? owner
      : null;
  }

  hasMergeSignoffCard(url: string, head: string) {
    const { card } = currentMergeSignoff(new NeoAskTodoRepository(this.db), url, head);
    return !!card && codingMergeSignoffWaiting(card);
  }

  hasMergeCardTracking(url: string) {
    const tracked = this.rows(
      `SELECT 1 FROM neo_todos t
        WHERE t.id IN (${todosOfPr()}) AND +t.state IN ('todo', 'doing', 'blocked') LIMIT 1`,
      url
    );
    if (tracked.length) return true;
    return new NeoAskTodoRepository(this.db)
      .listCheckable()
      .some((todo) => todo.check?.pack === 'coding' && codingNamedPrKeys(todo).includes(url));
  }

  holder(url: string, ref: WorkRef): string | undefined {
    const key = codingPrKey(url);
    const rows = this.rows<{ todoId: string; prs: string }>(
      `SELECT t.id AS todoId, p.prs_json AS prs
         FROM pack_coding_todo_prs p
         JOIN neo_todos t ON t.id = p.todo_id AND t.state IN ('todo', 'doing', 'blocked')
         JOIN neo_todo_sessions s ON s.todo_id = p.todo_id
        WHERE json_extract(s.ref, '$.adapter') = ? AND json_extract(s.ref, '$.id') = ?
          AND json_extract(s.ref, '$.daemon') IS ?`,
      ref.adapter,
      ref.id,
      ref.daemon ?? null
    );
    const holders = rows.filter((row) =>
      (JSON.parse(row.prs) as NeoWorkPr[]).some((pr) => codingPrKey(pr.url) === key)
    );
    return holders.length === 1 ? holders[0].todoId : undefined;
  }

  readHolder(url: string, ref: WorkRef): Promise<string | undefined> {
    return gatewayFor(this.db).call(codingTodoPrReads, 'holder', url, ref);
  }

  waiting(todoIds: readonly string[]): Set<string> {
    return new Set(
      this.trackedPrs(todoIds).flatMap((pr) =>
        pr.closedAt !== null || codingPrStillChased(pr.state, pr.nudges) ? [pr.todoId] : []
      )
    );
  }

  readWaiting(todoIds: readonly string[]): Promise<Set<string>> {
    return gatewayFor(this.db).call(codingTodoPrReads, 'waiting', todoIds);
  }

  parked(todoIds: readonly string[]): Set<string> {
    return new Set(
      this.prsByTodo(todoIds).flatMap(({ todoId, prs }) =>
        prs.some((pr) => pr.state === 'OPEN') ? [todoId] : []
      )
    );
  }

  readParked(todoIds: readonly string[]): Promise<Set<string>> {
    return gatewayFor(this.db).call(codingTodoPrReads, 'parked', todoIds);
  }

  stuck(todos: readonly CodingStuckTodo[], now: number): Map<string, NeoPackStuck> {
    const ledger = new CodingPrLedgerRepository(this.db);
    const stuck = new Map<string, NeoPackStuck>();
    const waits = new Map(todos.map(({ id, waitsFor }) => [id, waitsFor]));
    for (const pr of this.trackedPrs([...waits.keys()])) {
      const target = parsePrUrl(pr.url);
      const waitsFor = waits.get(pr.todoId);
      if (!target || (waitsFor && !waitsFor.includes(codingPrKey(pr.url) ?? ''))) continue;
      const repo = ledger.canonicalRepo(`${target.owner}/${target.repo}`);
      const stall = planCodingPrStall(
        pr,
        pr.state === 'waiting_review' ? readCodingPrComments(this.db, repo, target.number) : [],
        ledger.policy(repo),
        readCodingWaitLimits(this.db, repo),
        now
      );
      const known = stuck.get(pr.todoId);
      if (stall && (!known || stall.since < known.since)) stuck.set(pr.todoId, stall);
    }
    return stuck;
  }

  readStuck(todos: readonly CodingStuckTodo[], now: number): Promise<Map<string, NeoPackStuck>> {
    return gatewayFor(this.db).call(codingTodoPrReads, 'stuck', todos, now);
  }

  private prsByTodo(todoIds: readonly string[]): { todoId: string; prs: NeoWorkPr[] }[] {
    return (
      this.db
        .prepare(
          `SELECT todo_id AS todoId, prs_json AS prs FROM pack_coding_todo_prs
            WHERE todo_id IN (SELECT value FROM json_each(?))`
        )
        .all(JSON.stringify(todoIds)) as { todoId: string; prs: string }[]
    ).map(({ todoId, prs }) => ({ todoId, prs: JSON.parse(prs) as NeoWorkPr[] }));
  }

  choiceUrls(todos: readonly NeoTodo[]): string[] {
    const tracked = this.prsByTodo(todos.map((todo) => todo.id));
    return [
      ...todos.flatMap(codingNamedPrKeys),
      ...tracked.flatMap(({ prs }) => prs.filter((pr) => pr.state === 'OPEN').map((pr) => pr.url)),
    ];
  }

  prStatusLines(todoIds: readonly string[]): Map<string, NeoStatusLine> {
    const ledger = new CodingPrLedgerRepository(this.db);
    return new Map(
      this.prsByTodo(todoIds).flatMap(({ todoId, prs }) => {
        const line = codingPrStatusLine(prs, (url) => ledger.stateOf(url));
        return line ? [[todoId, line] as const] : [];
      })
    );
  }

  readPrStatusLines(todoIds: readonly string[]): Promise<Map<string, NeoStatusLine>> {
    return gatewayFor(this.db).call(codingTodoPrReads, 'prStatusLines', todoIds);
  }

  openLedger(todoIds: readonly string[]) {
    return this.trackedPrs(todoIds).flatMap(({ closedAt, ...pr }) =>
      closedAt === null ? [pr] : []
    );
  }

  private trackedPrs(todoIds: readonly string[]): {
    todoId: string;
    url: string;
    state: CodingPrState | null;
    since: number | null;
    nudges: number;
    closedAt: number | null;
    head: string | null;
    readAt: number | null;
  }[] {
    const ledger = this.db.prepare(
      'SELECT state, state_since AS since, closed_at AS closedAt, nudges, head, read_at AS readAt FROM pack_coding_pr_ledger WHERE repo = ? AND number = ?'
    );
    return this.prsByTodo(todoIds).flatMap(({ todoId, prs }) =>
      prs.flatMap((pr) => {
        if (pr.state !== 'OPEN') return [];
        const parsed = parsePrUrl(pr.url);
        const row =
          parsed?.host.toLowerCase() === (process.env.GH_HOST ?? 'github.com').toLowerCase()
            ? (ledger.get(
                codingCanonicalRepo(this.db, `${parsed.owner}/${parsed.repo}`),
                Number(parsed.number)
              ) as
                | {
                    state: CodingPrState;
                    since: number;
                    closedAt: number | null;
                    nudges: number;
                    head: string;
                    readAt: number;
                  }
                | undefined)
            : undefined;
        return [
          {
            todoId,
            url: pr.url,
            state: row?.state ?? null,
            since: row?.since ?? null,
            nudges: row?.nudges ?? 0,
            closedAt: row?.closedAt ?? null,
            head: row?.head ?? null,
            readAt: row?.readAt ?? null,
          },
        ];
      })
    );
  }

  openPr(todoId: string): string | null {
    const todo = new NeoAskTodoRepository(this.db).getTodo(todoId);
    if (todo?.check?.pack !== 'coding' || todo.check.kind !== 'pr_merged') return null;
    const { required, replacements } = codingCheckPrs(todo, this.prs(todoId));
    const { live } = selectCheckedPrs(required, replacements);
    const keys = new Set(live.map((pr) => codingPrKey(pr.url)));
    return this.openLedger([todoId]).find((pr) => keys.has(codingPrKey(pr.url)))?.url ?? null;
  }

  readPlanUrls(todo: NeoTodo) {
    return gatewayFor(this.db).call(codingTodoPrReads, 'planUrls', todo);
  }

  planUrls(todo: NeoTodo, recorded = this.prs(todo.id)): string[] {
    const { required, replacements } = codingCheckPrs(todo, recorded);
    const { live } = selectCheckedPrs(required, replacements);
    const named = codingNamedPrKeys(todo);
    const urls = named.map((url) =>
      required.some((pr) => codingPrKey(pr.url) === url) ? null : url
    );
    return [...live.map((pr) => pr.url), ...urls.filter((url) => url !== null)];
  }

  planFacts(todo: NeoTodo, recorded = this.prs(todo.id), urls = this.planUrls(todo, recorded)) {
    const url = urls.length === 1 ? codingPrKey(urls[0]) : null;
    const pr = url && parsePrUrl(url);
    if (!url || !pr) return null;
    const ledger = new CodingPrLedgerRepository(this.db);
    const repo = ledger.canonicalRepo(`${pr.owner}/${pr.repo}`);
    const { watched, health, policy } = ledger.pollContext(repo);
    const row = watched ? ledger.prRow(repo, Number(pr.number)) : null;
    const recordedMerge = recorded.find(
      (entry) => codingPrKey(entry.url) === url && entry.state === 'MERGED'
    );
    const merged =
      ledger.mergedHead(url) ?? recordedMerge?.head ?? (row?.state === 'merged' ? row.head : null);
    return {
      url,
      merged: recorded.some((entry) => entry.state === 'OPEN' && codingPrKey(entry.url) !== url)
        ? null
        : (merged ?? null),
      row,
      health,
      policy,
    };
  }

  readPlanFacts(todo: NeoTodo) {
    return gatewayFor(this.db).call(codingTodoPrReads, 'planFacts', todo);
  }

  readPlanConsentNeeded(todo: NeoTodo) {
    return gatewayFor(this.db).call(codingTodoPrReads, 'planConsentNeeded', todo);
  }

  planConsentNeeded(todo: NeoTodo): boolean {
    if (!todo.plan || todo.check?.pack !== 'coding' || todo.check.kind !== 'pr_merged')
      return false;
    const urls = this.planUrls(todo);
    if (urls.length !== 1) return false;
    const [url] = urls;
    const key = codingPrKey(url);
    const ledger = new CodingPrLedgerRepository(this.db);
    const merged = this.prs(todo.id).find(
      (pr) => codingPrKey(pr.url) === key && pr.state === 'MERGED'
    );
    const mergedAt = merged?.mergedAt ?? ledger.mergedAt(url);
    if (mergedAt === null) return true;
    const rollout = migrationAppliedAt(this.db, NEO_PLAN_SIGNOFF_ROLLOUT);
    return rollout === null || mergedAt >= rollout;
  }

  plansForPr(url: string): NeoTodo[] {
    const recorded = this.rows<{ todoId: string }>(todosOfPr(), url);
    const planned = this.rows<{ todoId: string }>(
      `SELECT t.id AS todoId FROM neo_matters m CROSS JOIN neo_todos t ON t.matter_id = m.id
        WHERE m.status = 'open' AND t.plan = 1`
    );
    const ids = [...recorded, ...planned].map(({ todoId }) => todoId);
    return new NeoAskTodoRepository(this.db)
      .getTodos(ids)
      .filter(
        (todo) => this.planConsentNeeded(todo) && codingPrKey(this.planUrls(todo)[0]) === url
      );
  }

  mergeConsent(url: string, revision: string, comparison?: string | false): CodingMergeConsent {
    const key = codingPrKey(url) ?? url;
    const plans = this.plansForPr(key);
    const store = new NeoAskTodoRepository(this.db);
    if (!plans.length)
      return codingMergeSigned(currentMergeSignoff(store, key, revision, comparison).card)
        ? true
        : undefined;
    const active = plans.filter(
      (todo) => todo.blockedBy !== 'failure' && store.getCheckable(todo.id)
    );
    return active.length ? active.every((todo) => store.planConsent(todo, revision)) : 'withdrawn';
  }

  readMergeConsent(
    url: string,
    revision: string,
    comparison?: string | false
  ): Promise<CodingMergeConsent> {
    return gatewayFor(this.db).call(codingTodoPrReads, 'mergeConsent', url, revision, comparison);
  }

  planPrMerged(url: string, todoId?: string | null): boolean {
    return (
      !!new CodingPrLedgerRepository(this.db).mergedHead(url) ||
      (!!todoId &&
        this.prs(todoId).some((pr) => codingPrKey(pr.url) === url && pr.state === 'MERGED'))
    );
  }

  readPlanRevision(todo: NeoTodo) {
    return gatewayFor(this.db)
      .call(codingTodoPrReads, 'planRevision', todo)
      .then(({ revision }) => revision);
  }

  planRevision(todo: NeoTodo): { revision: string | null; merged: boolean } {
    if (todo.check?.kind !== 'pr_merged') return { revision: '', merged: false };
    const recorded = this.prs(todo.id);
    const urls = this.planUrls(todo, recorded).toSorted();
    const merged = this.planFacts(todo, recorded, urls)?.merged;
    if (merged) return { revision: merged, merged: true };
    const ledger = new CodingPrLedgerRepository(this.db);
    const heads = urls.map((url) => ledger.mergedHead(url) ?? this.stageFacts.readHead(url)?.head);
    const revision =
      !heads.length || heads.some((head) => !head)
        ? null
        : heads.length === 1
          ? heads[0]!
          : JSON.stringify(heads);
    return { revision, merged: false };
  }

  readOpenPr(todoId: string): Promise<string | null> {
    return gatewayFor(this.db).call(codingTodoPrReads, 'openPr', todoId);
  }

  readOpenLedger(todoIds: readonly string[]) {
    return gatewayFor(this.db).call(codingTodoPrReads, 'openLedger', todoIds);
  }

  record(todoId: string, prs: readonly NeoWorkPr[], now: number): void {
    for (const pr of prs) if (pr.head) this.stageFacts.observeHead(pr.url, pr.head, now);
    this.db
      .prepare(
        `INSERT INTO pack_coding_todo_prs (todo_id, prs_json, read_at) VALUES (?, ?, ?)
         ON CONFLICT(todo_id) DO UPDATE SET prs_json = excluded.prs_json, read_at = excluded.read_at`
      )
      .run(todoId, JSON.stringify(prs), now);
  }
}

const prNumber = (pr: NeoWorkPr) => `#${pr.url.replace(/\/+$/, '').split('/').pop()}`;

const createdAt = (pr: NeoWorkPr) => pr.createdAt ?? 0;

export const CODING_PR_REPLACEMENT_GRACE_MS = 15 * 60_000;

function selectCheckedPrs(prs: readonly NeoWorkPr[], replacements: readonly NeoWorkPr[]) {
  const live = prs.filter((pr) => pr.state !== 'CLOSED');
  const spare = [...live, ...replacements.filter((pr) => pr.state !== 'CLOSED')].sort(
    (a, b) => createdAt(a) - createdAt(b)
  );
  const unreplaced = prs
    .filter((pr) => pr.state === 'CLOSED')
    .sort((a, b) => createdAt(a) - createdAt(b))
    .filter((closed) => {
      const at = spare.findIndex((pr) => createdAt(pr) > createdAt(closed));
      if (at < 0) return true;
      const [replacement] = spare.splice(at, 1);
      if (!live.includes(replacement)) live.push(replacement);
      return false;
    });
  return { live, unreplaced };
}

export function codingTodoCheck(
  kind: string,
  prs: readonly NeoWorkPr[],
  now = Date.now(),
  replacements: readonly NeoWorkPr[] = []
): NeoTodoCheckResult | null {
  if (kind !== 'pr_merged') return null;
  const { live, unreplaced } = selectCheckedPrs(prs, replacements);
  const expired = unreplaced.filter(
    (pr) => now - (pr.closedAt ?? 0) >= CODING_PR_REPLACEMENT_GRACE_MS
  );
  if (expired.length)
    return {
      done: false,
      evidence: null,
      failed: `${expired.map(prNumber).join(' ')} closed without merging and no pull request replaced it`,
    };
  if (unreplaced.length) return { done: false, evidence: null };
  const merged = live.filter((pr) => pr.state === 'MERGED');
  return live.length && merged.length === live.length
    ? { done: true, evidence: `${merged.map(prNumber).join(' ')} merged` }
    : { done: false, evidence: null };
}

const CODING_TODO_STATUS_EN = {
  'todo.pr.merged': '{pr} merged',
  'todo.pr.closed': '{pr} closed',
  'todo.pr.ciFailing': '{pr} CI failing',
  'todo.pr.changesRequested': '{pr} needs changes',
  'todo.pr.waitingHuman': '{pr} waiting on the human',
  'todo.pr.waitingCi': '{pr} open, waiting on CI',
  'todo.pr.approved': '{pr} approved, waiting to merge',
  'todo.pr.waitingReview': '{pr} open, waiting on review',
  'todo.pr.noReviewer': '{pr} open, no reviewer yet',
  'todo.pr.approvedGreen': '{pr} approved and green',
  'todo.pr.approvedPending': '{pr} approved, CI still pending',
  'todo.pr.dirty': '{pr} in conflict with its base',
  'todo.pr.draft': '{pr} draft',
  'todo.reportedNoPr': 'Session says it is done; no PR found',
} as const;

const PR_CODES = {
  done: 'todo.pr.merged',
  failed: 'todo.pr.ciFailing',
  waiting: 'todo.pr.waitingCi',
  ready: 'todo.pr.approved',
  pending: 'todo.pr.waitingReview',
} as const;

const LEDGER_CODES: Record<CodingPrState, keyof typeof CODING_TODO_STATUS_EN> = {
  merged: 'todo.pr.merged',
  closed: 'todo.pr.closed',
  failing: 'todo.pr.ciFailing',
  changes_requested: 'todo.pr.changesRequested',
  waiting_review: 'todo.pr.waitingReview',
  waiting_ci: 'todo.pr.waitingCi',
  waiting_human: 'todo.pr.waitingHuman',
  unreviewed: 'todo.pr.noReviewer',
  approved_green: 'todo.pr.approvedGreen',
  approved_pending: 'todo.pr.approvedPending',
  waiting_cross_review: 'todo.pr.waitingReview',
  dirty: 'todo.pr.dirty',
  draft: 'todo.pr.draft',
};

export type CodingLedgerState = (url: string) => CodingPrState | null;

function prCode(pr: NeoWorkPr, ledger?: CodingLedgerState): keyof typeof CODING_TODO_STATUS_EN {
  const state = ledger?.(pr.url);
  if (state) return LEDGER_CODES[state];
  if (pr.state === 'CLOSED') return 'todo.pr.closed';
  if (pr.state === 'OPEN' && pr.checks === 'failing') return 'todo.pr.ciFailing';
  if (pr.state === 'OPEN' && pr.review === 'changes_requested') return 'todo.pr.changesRequested';
  return PR_CODES[neoWorkPrVerdict(pr)];
}

function codingPrStatusLine(
  prs: readonly NeoWorkPr[],
  ledger?: CodingLedgerState
): NeoStatusLine | null {
  return prs.length
    ? neoStatusLine(
        CODING_TODO_STATUS_EN,
        prs.map((pr) => ({ code: prCode(pr, ledger), params: { pr: prNumber(pr) } }))
      )
    : null;
}

export function codingTodoStatusLine(
  todo: Pick<NeoTodo, 'state' | 'report' | 'evidence'>,
  prs: readonly NeoWorkPr[],
  ledger?: CodingLedgerState
): NeoStatusLine | null {
  const line = codingPrStatusLine(prs, ledger);
  if (line) return line;
  return todo.state === 'done' && todo.report && !todo.evidence
    ? neoStatusLine(CODING_TODO_STATUS_EN, [{ code: 'todo.reportedNoPr', params: {} }])
    : null;
}

function neoGitRepo(remote: string | undefined): string | null {
  return neoRepositoryIdentity(remote)?.slice('repository:'.length) ?? null;
}

type CodingTodoPlace = {
  ask: string | null;
  peers: readonly string[];
  todo?: string | null;
  start?: true;
};

export function codingTodoRepository(
  todo: NeoTodoRepositoryDraft,
  claimed: readonly string[] = [],
  facts?: CodingTodoPlace
): string | null {
  if (facts && 'todo' in facts && !facts.start) return facts.todo ?? facts.ask ?? null;
  if (facts?.start && (facts.todo || facts.ask)) return facts.todo || facts.ask || null;
  const issue = todo.check?.kind === 'issue_closed' && codingIssueRef(todo.check);
  if (issue) return neoGitRepo(`github.com/${issue.owner}/${issue.repo}`);
  const urls =
    todo.check?.pack === 'coding'
      ? todo.check.kind === 'pr_approved' || todo.check.kind === 'pr_reviewed'
        ? [todo.check.params.url]
        : todo.check.params.urls
      : null;
  const pr = [...(Array.isArray(urls) ? urls : []), ...claimed]
    .map((url) => (typeof url === 'string' ? parsePrUrl(url) : null))
    .find(Boolean);
  if (pr) return neoGitRepo(`${pr.host}/${pr.owner}/${pr.repo}`);
  if (facts?.start) return null;
  const named = todo.named?.repository;
  const place = todo.target?.verb === 'start' ? todo.target.place : null;
  const repositories = [...new Set(facts?.peers)];
  return (
    (typeof named === 'string'
      ? neoGitRepo(/^[\w.-]+\/[\w.-]+$/.test(named.trim()) ? `github.com/${named.trim()}` : named)
      : null) ??
    place?.remotes?.map(neoGitRepo).find(Boolean) ??
    (place || repositories.length !== 1 ? null : repositories[0])
  );
}

function codingCheckRefs(check: NeoTodoCheck | null): string[] {
  const urls = Array.isArray(check?.params.urls) ? check.params.urls : [];
  return urls.flatMap((url) => {
    const pr = typeof url === 'string' ? parsePrUrl(url) : null;
    return pr ? [`${pr.owner}/${pr.repo}#${pr.number}`] : [];
  });
}

function codingIssueRef(check: NeoTodoCheck | null) {
  const match =
    typeof check?.params.issue === 'string'
      ? /^([\w.-]+)\/([\w.-]+)#([1-9]\d*)$/.exec(check.params.issue)
      : null;
  return match && Number.isSafeInteger(Number(match[3]))
    ? { owner: match[1], repo: match[2], number: Number(match[3]) }
    : null;
}

function codingIssueCheck(issue: NeoRefState | undefined): NeoTodoCheckResult {
  return issue?.kind === 'issue' && issue.state === 'CLOSED'
    ? issue.stateReason === 'COMPLETED'
      ? { done: true, evidence: `${issue.url} completed` }
      : issue.stateReason === 'NOT_PLANNED'
        ? { done: false, evidence: null, failed: `${issue.url} closed as NOT_PLANNED` }
        : { done: false, evidence: null }
    : { done: false, evidence: null };
}

export function codingTodoDoneWhen(check: NeoTodoCheck): string | null {
  if (check.kind === 'pr_reviewed') return codingReviewedDoneWhen(check);
  if (check.kind === 'pr_approved')
    return `${check.params.url} approved under the repository's saved merge policy`;
  if (check.kind === 'issue_closed') return `${check.params.issue} completed`;
  if (check.kind === 'deployed')
    return `The running daemon build contains ${check.params.repo}@${check.params.sha}`;
  if (check.kind !== 'pr_merged') return null;
  const refs = codingCheckRefs(check);
  return refs.length
    ? `${refs.join(', ')} merged`
    : "The one pull request this todo's session opens is merged";
}

export function codingTodoCheckRefusal(
  draft: Parameters<NonNullable<NeoTodoPack['refuse']>>[0]
): string | null {
  if (draft.check?.kind === 'pr_approved')
    return codingApprovalUrl(draft.check.params.url)
      ? null
      : 'pr_approved_invalid_url: params.url must name a pull request.';
  if (draft.check?.kind === 'pr_reviewed')
    return codingReviewedParams(draft.check)
      ? null
      : "pr_reviewed_invalid: params must be {url: pull request, head: full 40-character commit, by: the reviewer's GitHub login}.";
  if (draft.check?.kind === 'issue_closed')
    return codingIssueRef(draft.check)
      ? null
      : 'issue_closed_invalid_issue: params.issue must be owner/repo#N.';
  if (draft.check?.kind === 'deployed')
    return typeof draft.check.params.repo === 'string' &&
      /^[\w.-]+\/[\w.-]+$/.test(draft.check.params.repo) &&
      typeof draft.check.params.sha === 'string' &&
      /^[0-9a-f]{40}$/.test(draft.check.params.sha)
      ? null
      : 'deployed_invalid: params must be {repo: owner/repo, sha: full 40-character commit}.';
  if (draft.check?.kind !== 'pr_merged') return null;
  const urls = draft.check.params.urls;
  if (
    urls !== undefined &&
    (!Array.isArray(urls) || urls.some((url) => typeof url !== 'string' || !codingPrKey(url)))
  )
    return 'pr_merged_invalid_urls: every URL must name a pull request.';
  return !draft.instruction?.trim() &&
    !draft.boundWorker &&
    draft.target?.verb !== 'bind' &&
    !codingCheckRefs(draft.check).length
    ? 'pr_merged_needs_urls: a todo with no instruction opens no pull request; name each one in params.urls.'
    : null;
}

type CodingTodoFacts = {
  prs: readonly NeoWorkPr[];
  observedAt: number;
  incomplete?: true;
  issue?: NeoRefState;
  external?: NeoTodoCheckResult;
};

export function createCodingTodoPolicy(
  repo: Pick<CodingTodoPrRepository, 'urls' | 'place'> &
    Partial<Pick<CodingTodoPrRepository, 'planRevision' | 'planConsentNeeded'>>
): Required<
  Pick<
    NeoTodoPack,
    | 'writerAdd'
    | 'doneWhen'
    | 'addUrls'
    | 'refuse'
    | 'record'
    | 'repository'
    | 'planRevision'
    | 'planConsentNeeded'
  >
> {
  const places = new WeakMap<NeoTodoPolicyScope, CodingTodoPlace>();
  const readPlace = (scope: NeoTodoPolicyScope) => {
    let place = places.get(scope);
    if (!place) {
      place = repo.place(scope);
      places.set(scope, place);
    }
    return place;
  };
  const repository: NonNullable<NeoTodoPack['repository']> = (todo, scope) =>
    codingTodoRepository(
      todo,
      scope && 'todo' in scope ? [] : todo.id ? repo.urls(todo.id) : [],
      scope && readPlace(scope)
    );
  const duplicateClaim = (
    draft: Parameters<NonNullable<NeoTodoPack['refuse']>>[0],
    peers: readonly NeoTodoCheckPeer[] | undefined,
    merge: boolean
  ) => {
    if (draft.check?.kind !== 'pr_merged' || !peers?.length) return null;
    const urls = Array.isArray(draft.check.params.urls) ? draft.check.params.urls : [];
    const keys = new Set(urls.flatMap((url) => codingPrKey(url) ?? []));
    if (!keys.size) return null;
    for (const peer of peers) {
      if (peer.id === draft.id || ['done', 'removed'].includes(peer.state)) continue;
      const coding = peer.check?.pack === 'coding';
      if ((coding && peer.check?.kind === 'pr_merged') !== merge) continue;
      const named = coding && Array.isArray(peer.check?.params.urls) ? peer.check.params.urls : [];
      const duplicate = [...named, ...repo.urls(peer.id)].find(
        (url) => typeof url === 'string' && keys.has(codingPrKey(url) ?? '')
      );
      if (duplicate)
        return `pr_already_tracked: ${duplicate} is already tracked by todo ${peer.id} "${peer.title}".`;
    }
    return null;
  };
  return {
    writerAdd: true,
    planConsentNeeded: (todo) => repo.planConsentNeeded?.(todo) ?? false,
    planRevision: (todo) => repo.planRevision?.(todo) ?? { revision: null, merged: false },
    repository,
    doneWhen: codingTodoDoneWhen,
    addUrls: (todo, urls) =>
      todo.check?.kind === 'pr_merged'
        ? {
            ...todo.check,
            params: {
              ...todo.check.params,
              urls: [
                ...new Set(
                  [
                    ...(Array.isArray(todo.check.params.urls) ? todo.check.params.urls : []),
                    ...urls,
                  ].map((url) => (typeof url === 'string' ? (codingPrKey(url) ?? url) : url))
                ),
              ],
            },
          }
        : null,
    refuse: (draft, peers, scope) => {
      if (scope) {
        const candidate = { ...draft, named: draft.named ?? null };
        const place = readPlace(scope);
        const hinted = () =>
          codingTodoRepository(candidate, candidate.id ? repo.urls(candidate.id) : [], {
            ask: place.ask,
            peers: place.peers,
          });
        const name = scope.edit
          ? (place.todo ?? hinted() ?? place.ask)
          : repository(candidate, scope);
        if (
          name &&
          draft.check?.pack === 'core' &&
          draft.check.kind === 'evidence' &&
          JSON.stringify(draft.check) !== JSON.stringify(scope.todo?.check) &&
          (typeof draft.check.params.url !== 'string' ||
            codingLinkIsComment(draft.check.params.url) === false)
        )
          return 'coding_evidence_refused: use pr_merged, pr_approved, pr_reviewed {url, head, by} for a review on an exact head, issue_closed, deployed, human_confirmed, or core.evidence {url} for an existing comment link.';
        if (
          draft.check?.pack === 'coding' &&
          (draft.target?.verb === 'send' || draft.target?.verb === 'bind')
        ) {
          const expected = name ?? hinted();
          const remotes = scope.workerRemotes?.map(neoGitRepo).filter(Boolean) ?? [];
          if (expected && !remotes.includes(neoGitRepo(expected)))
            return `worker_repository_mismatch: todo is ${expected}, worker ${draft.target.ref.id} is in ${remotes.join(', ') || 'unknown'}; send it to a worker of ${expected} or start one there.`;
        }
        return draft.target?.verb === 'start' && !draft.target.place && name
          ? `place_required: coding work for ${name} starts in its repository; pass target.place from work.find.`
          : null;
      }
      const refused = codingTodoCheckRefusal(draft);
      if (refused) return !peers && refused.startsWith('pr_merged_needs_urls:') ? null : refused;
      const duplicate = duplicateClaim(draft, peers, true);
      return duplicate
        ? `${duplicate} Continue that todo. For reviews, use core.evidence pointing at the review comment.`
        : null;
    },
    record: (draft, peers) => {
      const refused = codingTodoCheckRefusal(draft);
      if (!peers && refused) return refused;
      const duplicate = duplicateClaim(draft, peers, false);
      return duplicate ? `${duplicate} Continue that todo instead.` : null;
    },
  };
}

const CODING_WAIT_KINDS = ['pr_merged', 'checks_passing'];

function codingWaitUrls(condition: NeoTodoCheck): string[] | null {
  const { urls } = condition.params;
  return CODING_WAIT_KINDS.includes(condition.kind) &&
    Object.keys(condition.params).length === 1 &&
    Array.isArray(urls) &&
    urls.length > 0 &&
    urls.every((url): url is string => typeof url === 'string' && !!codingPrKey(url))
    ? urls
    : null;
}

function codingCheckPrs(todo: Pick<NeoTodo, 'check'>, prs: readonly NeoWorkPr[]) {
  const named = new Set(codingNamedPrKeys(todo));
  const isNamed = (pr: NeoWorkPr) => named.has(codingPrKey(pr.url) ?? '');
  return named.size
    ? { required: prs.filter(isNamed), replacements: prs.filter((pr) => !isNamed(pr)) }
    : { required: prs, replacements: [] };
}

export function createCodingTodoPack(
  repo: CodingTodoPrRepository,
  readPrs: NeoWorkPrReader,
  readRefs?: NeoRefStateReader,
  readApproval?: (url: string, persist: boolean) => Promise<NeoTodoCheckResult>,
  readDeployed?: (repo: string, sha: string) => Promise<NeoTodoCheckResult>,
  readReviews?: (check: NeoTodoCheck) => Promise<readonly CodingReview[] | null>
): NeoTodoPack & NeoTodoFactJudge<CodingTodoFacts | null> {
  type CheckTarget = Pick<NeoTodo, 'id' | 'check' | 'plan'>;
  const readFacts = async (todo: CheckTarget, persist = true): Promise<CodingTodoFacts | null> => {
    if (todo.check && todo.check.pack !== 'coding') return null;
    if (todo.check?.kind === 'pr_approved')
      return {
        prs: [],
        observedAt: Date.now(),
        external: await readApproval?.(String(todo.check.params.url), persist),
      };
    if (todo.check?.kind === 'pr_reviewed') {
      return {
        prs: [],
        observedAt: Date.now(),
        external: codingReviewedResult(todo.check, (await readReviews?.(todo.check)) ?? null),
      };
    }
    if (todo.check?.kind === 'deployed')
      return {
        prs: [],
        observedAt: Date.now(),
        external: await readDeployed?.(
          String(todo.check.params.repo).toLowerCase(),
          String(todo.check.params.sha)
        ),
      };
    const facts = await readCodingTurnFacts(todo, repo.turnPrs, readPrs);
    if (persist && !facts.incomplete)
      await repo.write('record', todo.id, [...facts.prs], facts.observedAt);
    if (todo.check?.kind !== 'issue_closed') return facts;
    const ref = codingIssueRef(todo.check);
    const [issue] = ref ? await (readRefs ?? (async () => []))([ref]) : [];
    return { prs: facts.prs, observedAt: facts.observedAt, issue };
  };
  const checked = (todo: CheckTarget, facts: CodingTodoFacts) => {
    const { required, replacements } = codingCheckPrs(todo, facts.prs);
    return todo.check?.kind === 'pr_approved' ||
      todo.check?.kind === 'pr_reviewed' ||
      todo.check?.kind === 'deployed'
      ? (facts.external ?? { done: false, evidence: null })
      : todo.check?.kind === 'issue_closed'
        ? codingIssueCheck(facts.issue)
        : todo.check
          ? codingTodoCheck(todo.check.kind, required, facts.observedAt, replacements)
          : null;
  };
  const check = async (todo: CheckTarget, persist: boolean) => {
    const facts = await readFacts(todo, persist);
    if (!facts) return null;
    if (facts.incomplete) return todo.check ? { done: false, evidence: null } : null;
    const result = checked(todo, facts);
    return !persist &&
      todo.plan &&
      todo.check?.kind === 'pr_merged' &&
      result?.done &&
      codingNamedPrKeys(todo).length === 1 &&
      facts.prs.filter((pr) => pr.state !== 'CLOSED').length === 1
      ? { ...result, canPinPlanUrl: true as const }
      : result;
  };
  return {
    readFacts,
    wait: {
      fromWorkerReport: (reason) => {
        const urls = [...new Set(readTurnUrls([reason]).flatMap((url) => codingPrKey(url) ?? []))];
        return urls.length ? { pack: 'coding', kind: 'pr_merged', params: { urls } } : null;
      },
      accepts: (condition) => codingWaitUrls(condition) !== null,
      read: async (condition) => {
        const urls = codingWaitUrls(condition);
        if (!urls) return null;
        const rows = await readPrs(urls);
        const named = urls.map((url) => {
          const key = codingPrKey(url);
          return rows?.find((row) => codingPrKey(row.url) === key);
        });
        if (named.some((row) => !row)) return null;
        const closed = named.find((row) => row?.state === 'CLOSED');
        if (closed) return { url: closed.url, merged: false, reason: 'closed without merging' };
        const met = (row: NeoWorkPr | undefined) =>
          row?.state === 'MERGED' ||
          (condition.kind === 'checks_passing' && row?.checks === 'passing');
        return named.every(met)
          ? {
              url: urls.join(', '),
              merged: true,
              ...(condition.kind === 'checks_passing' ? { event: 'checks passed' } : {}),
            }
          : 'pending';
      },
    },
    judge: (todo, facts) => {
      if (!facts || facts.incomplete || todo.check?.pack !== 'coding')
        return { state: 'no_opinion' };
      const result = checked(todo, facts);
      if (result?.failed) return { state: 'failed', reason: result.failed };
      return result?.done
        ? {
            state: 'done',
            evidence: result.evidence,
            ...(todo.plan && todo.check.kind === 'pr_merged'
              ? { completesStandalonePlan: true as const }
              : {}),
          }
        : { state: 'no_opinion' };
    },
    schema: createCodingPackTables,
    check: (todo, context) => check(todo, !context?.readOnly),
    checkStandalone: (condition, id) => check({ id, check: condition }, false),
    supportsStandaloneCheck: (condition) =>
      condition.kind !== 'pr_merged' || codingCheckRefs(condition).length > 0,
    statusLines: async (todos) => {
      const prLines = await repo.readPrStatusLines(todos.map((todo) => todo.id));
      return new Map(
        todos.flatMap((todo) => {
          const line = prLines.get(todo.id) ?? codingTodoStatusLine(todo, []);
          return line ? [[todo.id, line] as const] : [];
        })
      );
    },
    openPr: (todoId) => repo.readOpenPr(todoId),
    waiting: (todos) => repo.readWaiting(todos.map((todo) => todo.id)),
    parked: (todos) => repo.readParked(todos.map((todo) => todo.id)),
    stuck: (todos, now) =>
      repo.readStuck(
        todos.map(({ id, blockedBy, wait }) =>
          blockedBy === 'waiting' && wait?.until
            ? {
                id,
                waitsFor: (codingWaitUrls(wait.until) ?? []).flatMap(
                  (url) => codingPrKey(url) ?? []
                ),
              }
            : { id }
        ),
        now
      ),
    ...createCodingTodoPolicy(repo),
  };
}

export const codingTodoPrWrites = defineRepositoryOp(
  'coding.todoPrWrites',
  'write',
  CodingTodoPrRepository,
  ['record']
);

export const codingTodoPrReads = defineRepositoryOp(
  'coding.todoPrReads',
  'read',
  CodingTodoPrRepository,
  [
    'waiting',
    'parked',
    'stuck',
    'holder',
    'linkedIssues',
    'trackerFacts',
    'openLedger',
    'openPr',
    'prStatusLines',
    'planFacts',
    'planUrls',
    'planConsentNeeded',
    'planRevision',
    'mergePreviewOwner',
    'mergeConsent',
  ],
  ['mergeConsent']
);
