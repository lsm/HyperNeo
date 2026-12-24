import { missingScreenshots, signoffScreenshotReason, checkUiCard } from './ui-screenshots.ts';
import { codingPrKey } from './pr-key.ts';
import { createCodingIssueTracker } from './issue-tracker.ts';
import { codingSystemCards } from './system-cards.ts';
import { codingPrAdriftCards } from './pr-adrift-write.ts';
import { homeGithubProposalRead } from './home/github-proposal.ts';
import { NeoMatterRepository } from '../../../../storage/repositories/neo-matter-repository.ts';
import { withCodingWorkerStartBrief } from './worker-worktree-brief.ts';
import { createCodingHumanMergeOperation } from './human-merge-operation.ts';
import { CODING_MERGE_SIGNOFF } from './merge-signoff-text.ts';
import { refreshMergePreview } from './refresh-merge-preview.ts';
import { codingMergeSignoffWrites } from './merge-signoff-write.ts';
import { createCodingRetryMergeOperation } from './retry-merge-operation.ts';
import { admitCodingDaemonMerge, createCodingDaemonMergeSweep } from './daemon-merge-sweep.ts';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import {
  CODING_ATTENTION_KINDS,
  type CodingAttend,
  codingPrHeadEvent,
  scanCodingIdleOpenPrs,
} from './attention.ts';
import { checkCodingPrApproved } from './pr-approved.ts';
import { deliverCodingReviewAfterApproval } from './review-after-approval.ts';
import { checkCodingDeployed } from './deployed.ts';
import { readCodingReviews } from './pr-reviewed.ts';
import { createCodingLinkExists } from './link-exists.ts';
import { withCodingMergeContext, withCodingMergeFallback } from './merge-context.ts';
import { codingLedgerPollReads } from './ledger-poll-db.ts';
import { initializeCodingWatches } from './watched-repos.ts';
import type { Database } from '../../../../storage/sqlite-compat.ts';
import { captureSignoffFiles, createCodingPrFileOperation } from './pr-file-operation.ts';
import { runCodingReview } from './review.ts';
import { codingSignoffReview } from './signoff-review.ts';
import { withCodingWorkGoal } from './work-goal.ts';
import { withCodingWorkerProvenance } from './worker-provenance.ts';
import { createCodingMatterKey, type NeoRefStateReader } from './ask-prs.ts';
import { createCodingRefReader } from './ref-reader.ts';
import { NEO_PACK_CODING_INSTRUCTIONS, NEO_PACK_CODING_WORKER_RULES } from '@hyperneo/prompts';
import { type CodingTodoPrRepository, createCodingTodoPack } from './todo-prs.ts';
import type {
  NeoPack,
  NeoPackBrief,
  NeoPlanReadiness,
  NeoTodoRepositoryDraft,
} from '../../pack-contract.ts';
import { prepareCodingExecution } from './prepare-execution.ts';
import {
  codingLedgerReads,
  type CodingLedgerRead,
  type CodingPrLedgerRepository,
  readCodingLedgerRepo,
  reconcileCodingPrLedger,
} from './pr-ledger.ts';
import { type CodingPrEventRepository, deliverCodingPrEvents } from './pr-events.ts';
import { readCodingPostableReviews } from './review-comment.ts';
import type { CodingStageFact } from './stage-facts.ts';
import {
  type CodingPrSweepRepository,
  type CodingSweepDeps,
  codingFindingsText,
  sweepCodingPrs,
} from './pr-sweep.ts';
import { WORK_MESSAGE_MAX } from '../../../drivers/work-operations.ts';
import { type NeoWorkPrReader } from './work-prs.ts';
import { recordCodingSmoke } from './delivery-facts.ts';
import { readCodingDaemonMergeFacts, readCodingLocalMergeFacts } from './daemon-merge-facts.ts';
import { codingNoChecksNeedsHuman, decideCodingDaemonMerge } from './daemon-merge-gates.ts';
import { prepareCodingMerge } from './merge-gates.ts';
import { deliverCodingHealth } from './health-delivery.ts';
import { CODING_WAIT_PREFERENCES } from './wait-limits.ts';
import { CODING_REVIEW_AFTER_PREFERENCE, CODING_STAGE_PREFERENCES } from './stage-preferences.ts';
import { decideCodingSessionTarget } from './session-target.ts';
import { CODING_CHANGE_CHECKS, CODING_WORK_KINDS, type CodingLines } from './stage-lines.ts';
import { createCodingReviewThreadReader } from './connector-review-thread-reader.ts';
import { createCodingQuotaReader, runCodingGh } from './ledger-quota.ts';
import { createCodingPlanFacts } from './plan-facts.ts';
import { codingMergeCardPolicy } from './merge-card.ts';
import { codingApprovedHead } from './work-account-worker.ts';
import { codingPrRowReads } from './pr-rows-worker.ts';
import { sweepCodingUnclaimedIssues } from './unclaimed-issues.ts';
import { Logger } from '../../../logger.ts';
import { gatewayFor } from '../../../../storage/db-gateway/db-gateway.ts';
import { createCodingWorkAccounts } from './work-account.ts';

const log = new Logger('NeoCodingPack');

export const CODING_PACK_BRIEF: NeoPackBrief = {
  id: 'coding',
  describe:
    'Software work in git repositories: pull requests, CI, review and merging. Assign agent reviews only through neo.coding.assign. Never ask workers to launch agent CLIs. Check pr_approved {url} waits for saved-policy approval; pr_reviewed {url, head, by} waits for a review by that GitHub login on that exact head; pr_merged waits for merge. Multi-PR work uses one PR per todo, chained with after; name each opened PR with neo.todo.edit addUrls.',
  skill: 'coding-pack',
};

export function createCodingPack(deps: {
  database: () => Database;
  readPrs: NeoWorkPrReader;
  readRefStates?: NeoRefStateReader;
  todoPrs: CodingTodoPrRepository;
  prLedger: CodingPrLedgerRepository;
  prSweep: CodingPrSweepRepository;
  prEvents: CodingPrEventRepository;
  prSweepDeps: Omit<CodingSweepDeps, 'host'>;
  attend: CodingAttend;
  projectRepos: {
    (projectId: string): string[];
    (): string[] | Promise<string[]>;
  };
  readCardPr?: typeof runCodingGh;
  readLedgerRepo?: CodingLedgerRead;
  lines?: CodingLines;
  postReviewComments?: (
    read: () => Promise<readonly CodingStageFact[]>,
    posted: (fact: CodingStageFact, marker: string) => Promise<void>,
    held: (host: string, until: number) => Promise<void>
  ) => Promise<void>;
}): NeoPack & {
  readMergeFacts: typeof readCodingDaemonMergeFacts;
  decideMerge: typeof decideCodingDaemonMerge;
  recordSmoke: typeof recordCodingSmoke;
  prepareMerge: typeof prepareCodingMerge;
  review: typeof runCodingReview;
} {
  const sweepRepos = async () =>
    (await gatewayFor(deps.database()).call(codingLedgerPollReads, 'watchedRepos')) ??
    deps.projectRepos();
  const workerContext = (text: string, todo?: NeoTodoRepositoryDraft & { askId: string }) => {
    if (!todo) return withCodingMergeFallback(text);
    const scope = todo.id
      ? { ask: { id: todo.askId }, todo: { id: todo.id, check: todo.check ?? null } }
      : null;
    const resolved = (scope ? todos.repository?.(todo, scope) : null) ?? todos.repository?.(todo);
    const repo = resolved?.replace(/^github\.com\//, '') ?? null;
    return repo
      ? withCodingMergeContext(text, [{ repo, policy: deps.prLedger.policy(repo) }])
      : withCodingMergeFallback(text);
  };
  const notificationContext = async (text: string) =>
    withCodingMergeContext(text, await deps.prLedger.policyContextCurrent(text));
  const prSweepDeps: CodingSweepDeps = {
    host: process.env.GH_HOST ?? 'github.com',
    tell: async (ref, key, text, pr, findings) => {
      const context = (await notificationContext(text)).slice(text.length);
      return deps.prSweepDeps.tell(
        ref,
        key,
        `${text}${codingFindingsText(findings, WORK_MESSAGE_MAX - text.length - context.length)}${context}`,
        pr && (await deps.todoPrs.readHolder(pr, ref))
      );
    },
    human: async (key, text) => (await deps.prSweepDeps.human?.(key, text)) ?? false,
    wake: async (key, text) => deps.prSweepDeps.wake(key, await notificationContext(text)),
    neoSessionId: async () => (await deps.prSweepDeps.neoSessionId?.()) ?? null,
  };
  const attend: CodingAttend = async (event) =>
    deps.attend({
      ...event,
      facts: { text: await notificationContext(String(event.facts.text)) },
    });
  const previews = new Set<string>();
  const mergeSweep = createCodingDaemonMergeSweep(
    deps.database,
    deps.prLedger,
    deps.prEvents,
    {
      ...prSweepDeps,
      attend,
      signoff: async (url, facts, policy) => {
        const db = deps.database();
        const gateway = gatewayFor(db);
        const waiting = await gateway.call(codingMergeSignoffWrites, 'ask', url, facts, policy);
        const key = url + ':' + facts.head;
        if (waiting && facts.body && !previews.has(key)) {
          previews.add(key);
          void refreshMergePreview(db, url, facts.head, facts.body)
            .catch(() => false)
            .finally(() => previews.delete(key));
        }
        return waiting;
      },
    },
    undefined,
    (url, revision) => deps.todoPrs.readMergeConsent(url, revision)
  );
  const refreshThreads = createCodingReviewThreadReader(deps.database);
  const threadQuota = createCodingQuotaReader(runCodingGh);
  const workAccounts = createCodingWorkAccounts(deps.database, prSweepDeps.host);
  const todos = createCodingTodoPack(
    deps.todoPrs,
    deps.readPrs,
    deps.readRefStates ?? createCodingRefReader(() => deps.prLedger.refFacts),
    async (url, persist) => {
      const result = await checkCodingPrApproved(
        url,
        (repo) => deps.prLedger.policyCurrent(repo),
        undefined,
        (pr) => gatewayFor(deps.database()).call(codingLedgerReads, 'readStageFacts', pr)
      );
      const head = codingApprovedHead(url, result.evidence);
      if (persist && head) await workAccounts.captureReview(url, head);
      return result;
    },
    (repo, sha) => checkCodingDeployed(repo, sha, deps.prLedger.ancestryFacts),
    (check) => readCodingReviews(check)
  );
  const trackerOwners = () => new NeoMatterRepository(deps.database());
  const planReads = new Map<
    string,
    {
      key: string;
      expiresAt: number;
      facts: ReturnType<typeof readCodingDaemonMergeFacts>;
    }
  >();
  const planReady = async (todo: NeoTodo, purpose?: 'signoff'): Promise<NeoPlanReadiness> => {
    const plan = todo.check?.kind === 'pr_merged' ? await deps.todoPrs.readPlanFacts(todo) : null;
    if (!plan) return { reason: 'design_pr_missing' };
    const { url, merged, row, health, policy } = plan;
    if (merged) return { ready: true, revision: merged, merged: true };
    if (row?.state === 'closed') return { reason: 'design_pr_closed', terminal: true };
    if (
      !row ||
      !['approved_green', 'approved_pending', 'waiting_ci', 'waiting_human'].includes(row.state)
    )
      return {
        reason: row?.state ?? 'design_pr_unobserved',
        ...(row && purpose === 'signoff' ? { review: null } : {}),
      };
    if (health && health.reason !== 'complete') return { reason: health.reason };
    const key = JSON.stringify([row.head, row.state, row.updatedAt, row.stateSince, policy]);
    const now = Date.now();
    for (const [prUrl, entry] of planReads) if (entry.expiresAt <= now) planReads.delete(prUrl);
    const prior = planReads.get(url);
    const pending =
      prior?.key === key ? prior.facts : readCodingDaemonMergeFacts(deps.database(), url);
    if (pending !== prior?.facts)
      planReads.set(url, { key, expiresAt: now + 60_000, facts: pending });
    const read = await pending;
    const facts =
      pending === prior?.facts ? await readCodingLocalMergeFacts(deps.database(), url, read) : read;
    if (facts.ok && facts.state === 'CLOSED') return { reason: 'design_pr_closed', terminal: true };
    const result = admitCodingDaemonMerge(
      {
        url,
        head: row.head,
        policy,
        ledgerState: row.state,
        stateSince: row.stateSince,
        facts,
      },
      true
    );
    if (!result.value || !facts.ok)
      return {
        reason: result.reason ?? 'design_pr_unobserved',
        ...(purpose === 'signoff' && facts.ok && facts.head === row.head
          ? { review: codingSignoffReview(facts, policy) }
          : {}),
      };
    const manual =
      policy.mergeBy !== 'daemon' ||
      policy.mergePolicy === 'human' ||
      codingNoChecksNeedsHuman(
        policy,
        facts.requiredCi.count,
        facts.requiredCi.hasOptionalChecks === true
      );
    const revision = result.value.head;
    const ready: NeoPlanReadiness = { ready: true, revision, ...(manual ? { manual: true } : {}) };
    if (purpose === 'signoff' && missingScreenshots(facts)) {
      await attend(
        codingPrHeadEvent(
          'coding.plan_consent_unavailable',
          { url, head: revision },
          row.stateSince,
          `Design sign-off held for ${url}. ${signoffScreenshotReason}`
        )
      );
      return { reason: signoffScreenshotReason };
    }
    if (purpose !== 'signoff') return ready;
    const signoff = { ...ready, review: codingSignoffReview(facts, policy) };
    if (!facts.files) return signoff;
    const paths = facts.files.filter(
      (path) => /\.(md|markdown)$/i.test(path) && !facts.deletedPaths.includes(path)
    );
    if (!paths.length) return signoff;
    return {
      ...signoff,
      preview: () =>
        captureSignoffFiles(
          deps.database(),
          todo.askId,
          url,
          revision,
          paths,
          async () => (await deps.todoPrs.readPlanRevision(todo)) === revision,
          undefined
        ),
    };
  };
  return {
    ...CODING_PACK_BRIEF,
    systemCards: codingSystemCards,
    buttonOnlyCard: async ({ id, cause }) =>
      cause === CODING_MERGE_SIGNOFF ||
      (await gatewayFor(deps.database()).run(homeGithubProposalRead, null))?.question_id === id,
    checkCard: (proposal) => checkUiCard(proposal, deps.readCardPr, sweepRepos),
    cardPolicy: (request) => codingMergeCardPolicy(deps.todoPrs, request),
    readMergeFacts: readCodingDaemonMergeFacts,
    decideMerge: decideCodingDaemonMerge,
    recordSmoke: recordCodingSmoke,
    prepareMerge: prepareCodingMerge,
    operations: [
      createCodingHumanMergeOperation(undefined, (url) => {
        planReads.delete(codingPrKey(url) ?? url);
        mergeSweep.invalidate(url);
      }),
      createCodingRetryMergeOperation(
        deps.database,
        deps.prLedger,
        undefined,
        mergeSweep.invalidate
      ),
      createCodingPrFileOperation(deps.database),
    ],
    linkExists: createCodingLinkExists(),
    tracker: createCodingIssueTracker({
      facts: (askIds) => deps.todoPrs.readTrackerFacts(askIds),
      createdAt: async (marker) => {
        const [, kind, id] = marker.split(':');
        if (!id) return null;
        const owner = await trackerOwners().read(kind === 'ask' ? 'getMatter' : 'getTodo', id);
        return owner?.createdAt ?? null;
      },
    }),
    workKinds: CODING_WORK_KINDS,
    changeChecks: CODING_CHANGE_CHECKS,
    preferences: {
      mirror_issues: {
        label: { en: 'Mirror plans to GitHub Issues', 'zh-Hans': '把计划同步到 GitHub Issues' },
        valueLabels: {},
        valueDescriptions: {
          true: { en: 'Create issues for plans and todos.', 'zh-Hans': '为计划和待办创建问题。' },
          false: { en: 'Keep plans in Neo.', 'zh-Hans': '计划只保存在 Neo。' },
        },
        scope: 'repo',
        type: { kind: 'boolean' },
        default: false,
        question: {
          en: 'Mirror plans to GitHub Issues?',
          'zh-Hans': '将计划同步到 GitHub Issues 吗？',
        },
        ask: 'Mirror plans and their todos to GitHub Issues in this private repository?',
      },
      watchedRepos: {
        label: { en: 'Watched repositories', 'zh-Hans': '关注的仓库' },
        valueLabels: {},
        valueDescriptions: {},
        scope: 'global',
        type: { kind: 'repositories' },
        default: [],
        question: { en: 'Which repositories should be watched?', 'zh-Hans': '要关注哪些仓库？' },
        ask: 'Which repositories should this instance watch?',
      },
      ...CODING_STAGE_PREFERENCES,
      ...CODING_WAIT_PREFERENCES,
      'review.after': CODING_REVIEW_AFTER_PREFERENCE,
      provenance: {
        label: { en: 'Independent model provenance', 'zh-Hans': '独立模型来源' },
        valueLabels: {
          true: { en: 'Require independent model provenance', 'zh-Hans': '要求独立模型来源' },
          false: { en: 'Disable model provenance requirements', 'zh-Hans': '关闭模型来源要求' },
        },
        valueDescriptions: {
          true: {
            en: 'Require the author model and harness, and a different reviewer model.',
            'zh-Hans': '要求记录作者模型和工具，并由不同模型审查。',
          },
          false: { en: 'Do not require independent provenance.', 'zh-Hans': '不要求独立来源。' },
        },
        scope: 'repo',
        type: { kind: 'boolean' },
        default: true,
        question: {
          en: 'Require independent model provenance?',
          'zh-Hans': '要求独立模型来源吗？',
        },
        ask: 'Require author model and harness provenance and a different reviewer model? Until answered, this is on without saving a preference.',
      },
      crossModelReview: {
        label: { en: 'Cross-model review', 'zh-Hans': '跨模型审查' },
        valueLabels: {
          true: { en: 'Require a review by a different model', 'zh-Hans': '要求不同模型审查' },
          false: { en: 'No cross-model review gate', 'zh-Hans': '不要求跨模型审查' },
        },
        valueDescriptions: {
          true: {
            en: 'Wait for a different model to review the latest commit.',
            'zh-Hans': '等待不同模型审查最新提交。',
          },
          false: { en: 'Do not require a different model.', 'zh-Hans': '不要求不同模型审查。' },
        },
        scope: 'repo',
        type: { kind: 'boolean' },
        default: false,
        question: {
          en: 'Require a review by a different model?',
          'zh-Hans': '要求不同模型审查吗？',
        },
        ask: 'Hold bot-approved green PRs until a model different from the Agent line has passed a Review on the head?',
      },
      allowNoChecksMerge: {
        label: { en: 'Allow merging without checks', 'zh-Hans': '允许无检查合并' },
        valueLabels: {
          true: { en: 'Allow for this repository', 'zh-Hans': '允许本仓库' },
          false: { en: 'Hand off to the human', 'zh-Hans': '交给人类合并' },
        },
        valueDescriptions: {
          true: {
            en: 'Allow a merge with no required checks or review bot.',
            'zh-Hans': '允许没有必需检查或审查机器人的合并。',
          },
          false: {
            en: 'Ask the human to merge when no checks or review bot are required.',
            'zh-Hans': '没有必需检查或审查机器人时交给人类合并。',
          },
        },
        scope: 'repo',
        type: { kind: 'boolean' },
        default: false,
        question: {
          en: 'Allow merging without required checks?',
          'zh-Hans': '允许无必需检查合并吗？',
        },
        ask: 'Allow zero-required-check merges without a review bot in this repository? Only an explicit repository setting enables this; all other merge gates still apply.',
      },
      mergeBy: {
        label: { en: 'Merge executor', 'zh-Hans': '合并执行者' },
        valueLabels: {
          owner: { en: 'PR owner', 'zh-Hans': 'PR 负责人' },
          daemon: { en: 'Daemon', 'zh-Hans': '守护进程' },
        },
        valueDescriptions: {
          owner: { en: 'The pull request owner merges.', 'zh-Hans': '由拉取请求负责人合并。' },
          daemon: {
            en: 'The daemon merges after the gates pass.',
            'zh-Hans': '检查通过后由守护进程合并。',
          },
        },
        scope: 'repo',
        type: { kind: 'enum', values: ['owner', 'daemon'] },
        default: 'owner',
        question: {
          en: 'Who should merge eligible pull requests?',
          'zh-Hans': '谁来合并符合条件的拉取请求？',
        },
        ask: 'Who should merge eligible PRs? Owner is the default; daemon squash-merges eligible PRs after fresh gates pass.',
      },
      mergePolicy: {
        label: { en: 'Merge policy', 'zh-Hans': '合并规则' },
        valueLabels: {
          review_bot: { en: 'CI and review bot approval', 'zh-Hans': 'CI 通过且审查机器人批准' },
          ci_only: { en: 'CI passes', 'zh-Hans': 'CI 通过' },
          human: { en: 'Human approval', 'zh-Hans': '人工批准' },
        },
        valueDescriptions: {
          review_bot: {
            en: 'Wait for checks and the configured review bot.',
            'zh-Hans': '等待检查通过和指定审查机器人批准。',
          },
          ci_only: { en: 'Wait for the required checks.', 'zh-Hans': '等待必需检查通过。' },
          human: { en: 'Wait for human approval.', 'zh-Hans': '等待人工批准。' },
        },
        scope: 'repo',
        type: { kind: 'enum', values: ['review_bot', 'ci_only', 'human'] },
        default: 'human',
        question: { en: 'How are pull requests reviewed?', 'zh-Hans': '如何审查拉取请求？' },
        ask: 'How are pull requests reviewed in this repository?',
      },
      reviewBot: {
        label: { en: 'Review bot', 'zh-Hans': '审查机器人' },
        valueLabels: {},
        valueDescriptions: {},
        scope: 'repo',
        type: { kind: 'login' },
        default: 'hyperneo-ai-test',
        question: { en: 'Which review bot must approve?', 'zh-Hans': '哪个审查机器人必须批准？' },
        ask: 'Which GitHub reviewer bot must approve?',
        askWhen: { key: 'mergePolicy', equals: 'review_bot' },
      },
      humanSignoff: {
        label: { en: 'Human sign-off paths or labels', 'zh-Hans': '人工审批路径或标签' },
        valueLabels: {
          '[]': {
            en: 'No extra human sign-off paths or labels',
            'zh-Hans': '无额外人工审批路径或标签',
          },
        },
        valueDescriptions: {
          '[]': {
            en: 'No additional paths or labels require approval.',
            'zh-Hans': '没有额外需要批准的路径或标签。',
          },
        },
        scope: 'repo',
        type: { kind: 'globs' },
        default: [],
        question: {
          en: 'Which paths or labels need human approval?',
          'zh-Hans': '哪些路径或标签需要人工批准？',
        },
        ask: 'Which path globs or labels require human sign-off? Use label:human-merge for an explicit label; bare names also match labels.',
      },
    },
    preparationPerRoundFields: ['head'],
    prepareExecution: prepareCodingExecution,
    workerTarget: (todo, target) =>
      decideCodingSessionTarget(deps.database(), todo, target, deps.lines),
    matterKey: () => createCodingMatterKey((id) => deps.projectRepos(id)),
    review: runCodingReview,
    todos: {
      ...todos,
      plan: {
        ready: planReady,
        consentNeeded: (todo) => deps.todoPrs.readPlanConsentNeeded(todo),
        breakdownBrief: async (todo, revision) => {
          const [url] = await deps.todoPrs.readPlanUrls(todo);
          return `Read the design at ${url} head ${revision}.`;
        },
      },
      planFacts: createCodingPlanFacts(),
      schema(db) {
        todos.schema(db);
        initializeCodingWatches(db, []);
      },
    },
    readFacts: todos.readFacts,
    judge: todos.judge,
    readWorkAccounts: workAccounts.read,
    attention: { kinds: CODING_ATTENTION_KINDS, scan: scanCodingIdleOpenPrs(deps.todoPrs) },
    finishedWorktreeOwners: () => deps.prLedger.read('finishedWorktreeOwners'),
    sweep: async (now) => {
      const transitions = await reconcileCodingPrLedger(
        deps.prLedger,
        await sweepRepos(),
        deps.readLedgerRepo ?? readCodingLedgerRepo,
        now,
        deps.readLedgerRepo
          ? undefined
          : async (url, cwd, quota) => {
              const allowed = await threadQuota.preflight('graphql', quota);
              return allowed.ok ? refreshThreads(url, cwd) : allowed;
            }
      );
      if (deps.postReviewComments)
        await deps.postReviewComments(
          () => readCodingPostableReviews(deps.database(), now),
          (fact, marker) => deps.prLedger.write('recordPostedReview', fact.url, marker),
          (host, until) => deps.prLedger.write('recordReviewCommentHold', host, until)
        );
      await deliverCodingReviewAfterApproval(deps.database(), prSweepDeps.host, attend, now);
      await mergeSweep(now);
      await deliverCodingPrEvents(deps.prEvents, transitions, prSweepDeps);
      await deliverCodingHealth(deps.prLedger, await sweepRepos(), deps.attend, now);
      await sweepCodingPrs(
        deps.prSweep,
        {
          ...prSweepDeps,
          attend,
          cards: codingPrAdriftCards(deps.database()),
        },
        now
      );
      const issues = sweepCodingUnclaimedIssues({
        db: deps.database(),
        host: prSweepDeps.host,
        attend,
        neoSessionId: (await prSweepDeps.neoSessionId?.()) ?? null,
        run: threadQuota,
      });
      if (!deps.readLedgerRepo)
        for (const repo of await sweepRepos())
          await issues(repo, now).catch((error) =>
            log.warn(`Unclaimed issues of ${repo} not read; the next sweep retries`, error)
          );
      await workAccounts.captureMerged();
    },
    stats: async (now) => ({
      'ready to merge >1h': await gatewayFor(deps.database()).call(
        codingPrRowReads,
        'readyCountBefore',
        now - 60 * 60 * 1000
      ),
    }),
    snapshotRows: (repos, now, openTodoIds) =>
      gatewayFor(deps.database()).call(codingPrRowReads, 'snapshot', repos, now, openTodoIds),
    instructions: () => NEO_PACK_CODING_INSTRUCTIONS,
    workerRules: NEO_PACK_CODING_WORKER_RULES,
    workerStartBrief: withCodingWorkerStartBrief,
    workerBrief: (instruction, identity, todo) =>
      withCodingWorkerProvenance(workerContext(instruction, todo), identity),
    workGoal: (instruction, goal, todo, reply) =>
      workerContext(withCodingWorkGoal(instruction, goal, true, reply), todo),
  };
}
