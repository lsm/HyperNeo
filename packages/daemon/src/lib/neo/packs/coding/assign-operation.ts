import { CodingReviewHandoff, codingHandoffWrites } from './review-merge-hold-worker.ts';
import { sameEffort } from '@hyperneo/shared/thinking';
import { gatewayFor } from '../../../../storage/db-gateway/db-gateway.ts';
import { workStartedSessionReads } from '../../../../storage/repositories/work-started-sessions-worker.ts';
import { withCodingWorkerStartBrief } from './worker-worktree-brief.ts';
import {
  CODING_REVIEW_BRIEF,
  QA_SYSTEM_CONTRACT,
  fillPrompt,
  neoToolDescription,
} from '@hyperneo/prompts';
import { workerSandboxOn } from '../../../drivers/worker-sandbox.ts';
import { isDeepStrictEqual } from 'node:util';
import { homedir, hostname } from 'node:os';
import { getNeoReadCheckoutPath } from './read-checkout-path.ts';
import { existsSync, realpathSync } from 'node:fs';
import { NeoRepository } from '../../../../storage/repositories/neo-repository.ts';
import { neoProjectFolders, neoRepositoryIdentity } from '../../project-mirror.ts';
import { z } from 'zod';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../../../../storage/sqlite-compat.ts';
import { NeoTodoSessionRepository } from '../../../../storage/repositories/neo-todo-session-repository.ts';
import { StartWorkResultSchema } from '../../../drivers/work-operations.ts';
import { runGhJson } from '../../../github/gh-lookup-helpers.ts';
import { githubUrlKey, parsePrUrl } from '../../../github/parse-pr-url.ts';
import { spawnProcess } from '../../../runtime-spawn/index.ts';
import { defineOperation, type OperationCaller } from '../../../operations/registry.ts';
import type { OperationOutcome } from '../../../operations/invoke.ts';
import { CodingAssignment as Assignment, CodingAssignmentsRepository } from './assignments.ts';
import { sameCodingWorkRef } from './delivery-facts.ts';
import type { CodingPrLedgerRepository } from './pr-ledger.ts';
import type { CodingTodoPrRepository } from './todo-prs.ts';
import { CodingStageTarget } from './stage-preferences.ts';
import { type CodingLines, rankCodingTargets } from './stage-lines.ts';
import { codingStageTargetReads } from './stage-target-db.ts';
import type { runCodingReview } from './review.ts';

const Input = z.object({
  todoId: z.string().min(1),
  url: z
    .string()
    .refine((url) => !!parsePrUrl(url))
    .meta({ examples: ['https://github.com/example/repo/pull/1'] }),
  head: z
    .string()
    .regex(/^[a-f\d]{40}$/i)
    .meta({ examples: ['a'.repeat(40)] }),
  acceptanceContract: z.string().trim().min(1),
  stage: z.enum(['review', 'verify']),
  candidates: z.array(CodingStageTarget).max(30),
  human: z.string().trim().min(1).optional(),
  handoff: CodingReviewHandoff.optional(),
});
type Input = z.infer<typeof Input>;
const Pr = z.object({
  body: z.string(),
  headRefOid: z.string(),
  state: z.literal('OPEN'),
  isCrossRepository: z.boolean().optional(),
});
type Pr = z.infer<typeof Pr>;
type Deps = {
  db: Database;
  ledger: CodingPrLedgerRepository;
  todos: CodingTodoPrRepository;
  review: typeof runCodingReview;
  invoke: (name: string, input: unknown, caller: OperationCaller) => Promise<OperationOutcome>;
  lines?: CodingLines;
};
type Failure = { ok: false; reason: string };
type Gate<T> = { value: T } | { reason: Failure };
const refuse = (reason: string): { reason: Failure } => ({ reason: { ok: false, reason } });
const storedStage = (input: Input) => (input.stage === 'verify' ? 'qa' : 'review');
const repoName = (input: Input) => {
  const pr = parsePrUrl(input.url)!;
  return `${pr.owner}/${pr.repo}`;
};

function admit(input: Input, deps: Deps): Gate<Assignment> {
  const todo = deps.db
    .prepare(
      `SELECT t.state FROM neo_todos t JOIN neo_matters a ON a.id=t.matter_id WHERE t.id=? AND a.status='open'`
    )
    .get(input.todoId) as { state: string } | undefined;
  const write = new NeoTodoSessionRepository(deps.db).readCard(input.todoId)?.ref;
  const contract = deps.db
    .prepare(
      "SELECT json_extract(value_json, '$.acceptanceContract') AS reference FROM pack_facts WHERE todo_id=? AND pack='coding' AND key LIKE 'assignment:%' LIMIT 1"
    )
    .get(input.todoId) as { reference: string } | undefined;
  const head = deps.db
    .prepare('SELECT head FROM pack_coding_stage_heads WHERE url=?')
    .get(githubUrlKey(input.url)) as { head: string } | undefined;
  if (
    !todo ||
    !['doing', 'blocked'].includes(todo.state) ||
    !write ||
    !deps.todos.linked(input.todoId, input.url)
  )
    return refuse('A live coding todo with a linked author and PR is required.');
  if (contract && contract.reference !== input.acceptanceContract)
    return refuse('The acceptance contract is immutable; use the original reference.');
  if (head?.head !== input.head)
    return refuse('Observe the current PR head in the coding ledger before assigning an actor.');
  return {
    value: {
      url: githubUrlKey(input.url),
      head: input.head,
      acceptanceContract: input.acceptanceContract,
      newDispatch: true,
      write,
    },
  };
}

async function repositoryProjectFolder(db: Database, name: string): Promise<string | null> {
  const projects = new NeoRepository(db);
  const view = getNeoReadCheckoutPath(...(name.split('/') as [string, string]));
  const identity = `repository:github.com/${name.toLowerCase()}`;
  const allProjects = projects.listProjects();
  for (const project of allProjects) {
    const aliases = projects.workspaceAliases(project.id, allProjects);
    if (
      !aliases.some((entry) => {
        const alias = entry.toLowerCase();
        return alias === identity || alias.startsWith(`repo:${name.toLowerCase()}\u0000`);
      })
    )
      continue;
    for (const place of neoProjectFolders(aliases)) {
      if (place.machine !== hostname() || place.folder === view || !existsSync(place.folder))
        continue;
      try {
        const root = spawnProcess(['git', 'rev-parse', '--show-toplevel'], {
          cwd: place.folder,
          stdout: 'pipe',
          stderr: 'ignore',
        });
        const [rootPath, rootCode] = await Promise.all([
          new Response(root.stdout).text(),
          root.exited,
        ]);
        if (rootCode || realpathSync(rootPath.trim()) !== realpathSync(place.folder)) continue;
        const git = spawnProcess(['git', 'config', '--local', '--get', 'remote.origin.url'], {
          cwd: place.folder,
          stdout: 'pipe',
          stderr: 'ignore',
        });
        const [remote, code] = await Promise.all([new Response(git.stdout).text(), git.exited]);
        if (!code && neoRepositoryIdentity(remote) === identity) return place.folder;
      } catch {
        continue;
      }
    }
  }
  return null;
}

export function createCodingAssignmentOperation(deps: Deps) {
  const assignments = new CodingAssignmentsRepository(deps.db),
    running = new Set<string>();
  async function startActor(
    input: Input,
    caller: OperationCaller,
    base: Assignment,
    pr: Pr
  ): Promise<Gate<Assignment>> {
    const review = assignments.read(input.todoId, input.url, input.head).review;
    if (input.stage === 'verify' && (!review || !sameCodingWorkRef(review.write, base.write)))
      return refuse('Assign Review on this head before Verify.');
    if (input.stage === 'review' && input.human)
      return {
        value: {
          ...base,
          actor: { kind: 'human', id: input.human },
          ref: { adapter: 'human', id: input.human },
        },
      };
    const previous =
      input.stage === 'review'
        ? (await gatewayFor(deps.db).call(workStartedSessionReads, 'todoRoles', input.todoId)).find(
            (entry) => entry.role === 'review'
          )
        : undefined;
    const continues = (target: Input['candidates'][number]) =>
      Number(
        !!previous &&
          target.adapter === previous.adapter &&
          target.model === previous.model &&
          sameEffort(target.effort, previous.effort, target.adapter)
      );
    const candidates = input.candidates
      .filter((target) => !target.place?.daemon)
      .sort((a, b) => continues(b) - continues(a));
    if (!candidates.length)
      return refuse('Configure an available independent actor on this daemon.');
    const { owner, repo } = parsePrUrl(input.url)!;
    const folder = await repositoryProjectFolder(deps.db, `${owner}/${repo}`);
    if (!folder)
      return refuse(
        `${owner}/${repo} has no known project folder on this machine, so no actor was started; open the repository as a project here, then assign again.`
      );
    const place = { machine: hostname(), folder, name: `${owner}/${repo}` };
    const select = async (candidates: Input['candidates']) => {
      const plan = await assignments.planTargetCurrent({
        repo: repoName(input),
        stage: input.stage,
        candidates,
        body: pr.body,
      });
      if (!plan.ok || !deps.lines)
        return plan.ok ? { ok: true as const, ...plan.choices[0] } : plan;
      const ranked = await rankCodingTargets(
        deps.lines,
        `coding.${input.stage}`,
        plan.choices.map((choice) => choice.target),
        await gatewayFor(deps.db).call(codingStageTargetReads, 'lineScope', {
          todoId: input.todoId,
          repo: repoName(input),
        })
      );
      if ('reason' in ranked) return { ok: false as const, reason: ranked.reason };
      const choice = plan.choices.find((entry) => entry.target === ranked.sources[0])!;
      return {
        ok: true as const,
        target: ranked.value[0],
        fallback: [...choice.fallback, ...ranked.skipped.map((line) => `Skipped ${line}.`)],
      };
    };
    const plan = await select(candidates);
    if (!plan.ok) return refuse(plan.reason);
    if (candidates.length < input.candidates.length)
      plan.fallback.unshift(
        'Candidates on another daemon were skipped: the project folder is resolved on this daemon.'
      );
    const prNumber = Number(parsePrUrl(input.url)!.number);
    const checkoutBrief = await withCodingWorkerStartBrief('', {
      pullRequest: prNumber,
      head: input.head,
      role: input.stage,
    });
    const message =
      input.stage === 'review'
        ? `${fillPrompt(CODING_REVIEW_BRIEF, {
            TODO_ID: input.todoId,
            PR_URL: input.url,
            PR_NUMBER: String(prNumber),
            HEAD: input.head,
            ACCEPTANCE_CONTRACT: input.acceptanceContract,
          })}\n\n${checkoutBrief}`
        : `${QA_SYSTEM_CONTRACT}\n\nCoding-pack Verify override for this run:\nThis worker may be reused from prior tasks; independence means it is not this PR's author or another stage actor for this head; reuse from earlier tasks or review rounds is allowed. The shared contract's workflow-specific Bash allowlist and direct GitHub posting procedure are replaced here by checkout in your own folder and reporting through Neo; respect actual permission denials. Before switching, preserve uncommitted or unpushed work: stop and report if the checkout would discard it, and never reset --hard or clean the folder to switch tasks.\n${checkoutBrief}\nTodo: ${input.todoId}. PR: ${input.url}. PR number: ${prNumber}. Exact head: ${input.head}. Acceptance contract: ${input.acceptanceContract}. Fetch origin, fetch +refs/pull/${prNumber}/head:refs/remotes/origin/pull/${prNumber}/head, check out exactly ${input.head} in your existing folder, and verify git rev-parse HEAD equals that SHA before inspecting code. Do not switch to a moving branch or alter the author's folder. Read the acceptance contract and cover every criterion and allowed scope. CI covers base integration; skip the shared contract's separate base-integration checkout and base-OID revalidation requirements. A new PR head requires a new assignment and verdict. Use the repository's .claude/skills/verify/SKILL.md (list and read relevant journeys) or Verify section in AGENTS.md. Before changing application code, locate that skill or section; if missing, report that evidence is blocked. Return durable evidence per criterion; stop owned test resources. Do not merge, close or complete the todo. Your verdict must name the exact reviewed head ${input.head}; report facts through Neo with this head and contract.`;
    const start = (target: z.infer<typeof CodingStageTarget>) =>
      deps.invoke(
        'work.start',
        {
          ...target,
          role: input.stage,
          place,
          todoId: input.todoId,
          title: `${input.stage === 'verify' ? 'Verify' : 'Review'}: ${input.todoId}`,
          message,
          provenance: true,
          ...(workerSandboxOn(pr.isCrossRepository)
            ? {
                preparation: {
                  pack: 'coding',
                  parameters: {
                    pullRequest: prNumber,
                    head: input.head,
                    role: input.stage,
                  },
                  sandbox: true,
                },
              }
            : {}),
        },
        caller
      );
    let outcome = await start(plan.target);
    if (outcome.kind !== 'completed') return refuse(outcome.message);
    let started = StartWorkResultSchema.parse(outcome.value);
    if (
      !started.ok &&
      [
        'unsupported_model',
        'unsupported_effort',
        'unsupported_preparation',
        'unknown_adapter',
      ].includes(started.reason) &&
      !isDeepStrictEqual(plan.target, candidates[0])
    ) {
      const fallback = await select([candidates[0]]);
      if (!fallback.ok) return refuse(fallback.reason);
      plan.fallback.push(
        `${started.reason}: preferred configuration unavailable; using the qualifying default.`,
        ...fallback.fallback
      );
      outcome = await start(fallback.target);
      if (outcome.kind !== 'completed') return refuse(outcome.message);
      started = StartWorkResultSchema.parse(outcome.value);
    }
    if (!started.ok) return refuse(`${started.reason}: ${started.detail}`);
    const { ref, model, effort } = started.value;
    if (sameCodingWorkRef(ref, base.write) || (review?.ref && sameCodingWorkRef(ref, review.ref)))
      return refuse('The actor must be independent of the author and earlier reviewer.');
    const actor = { kind: 'agent' as const, id: ref.id, harness: ref.adapter, model: model ?? '' };
    if (
      !model ||
      (input.stage === 'review' &&
        !deps.ledger.reviewerPolicy(repoName(input), pr.body, actor).qualifies)
    ) {
      await deps.invoke('work.stop', { ref }, caller);
      return refuse(
        'The started actor did not confirm a qualifying model; configure another actor.'
      );
    }
    return { value: { ...base, ref, actor, effort, fallback: plan.fallback } };
  }

  function hasReviewHandoff(
    input: Input
  ): input is Input & { handoff: NonNullable<Input['handoff']> } {
    return !!input.handoff;
  }

  async function acceptReviewHandoff(input: Input & { handoff: NonNullable<Input['handoff']> }) {
    const assignment = assignments.read(input.todoId, input.url, input.head).review;
    if (
      input.stage !== 'review' ||
      !assignment?.bot ||
      assignment.acceptanceContract !== input.acceptanceContract ||
      isDeepStrictEqual(assignment.write, input.handoff.ref)
    )
      return {
        ok: false as const,
        reason: 'A bot assignment and an independent reviewer are required.',
      };
    const recorded = await gatewayFor(deps.db).call(
      codingHandoffWrites,
      'record',
      input.todoId,
      githubUrlKey(input.url),
      input.head,
      input.handoff
    );
    return recorded
      ? { ok: true as const, assignment, reviewHandoff: input.handoff }
      : {
          ok: false as const,
          reason: 'The review handoff is unaccepted, stale or already retired.',
        };
  }

  const assign = (superpipe({ handoffFinished: Boolean })('neo.coding.assign') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      (input: Input) => {
        if (running.has(input.todoId))
          return refuse('Actor assignment is already in progress for this todo.');
        running.add(input.todoId);
        return { value: input.todoId };
      },
      'input',
      'result:assignment'
    )
    .pipe((todoId: string) => ({ lockedTodo: todoId, assignment: null }), 'assignment', [
      'lockedTodo',
      'assignment',
    ])
    .pipe(
      (input: Input) => (hasReviewHandoff(input) ? acceptReviewHandoff(input) : null),
      'input',
      'assignment'
    )
    .pipe('!handoffFinished', 'assignment')
    .pipe((input: Input) => admit(input, deps), 'input', 'result:assignment')
    .pipe(
      async (input: Input): Promise<Gate<Pr>> => {
        const read = await runGhJson(
          ['gh', 'pr', 'view', input.url, '--json', 'body,headRefOid,state,isCrossRepository'],
          homedir(),
          spawnProcess
        );
        const pr = Pr.safeParse(read.ok ? read.data : null);
        return pr.success && pr.data.headRefOid === input.head
          ? { value: pr.data }
          : refuse('Read the current PR head before assigning an actor.');
      },
      'input',
      'result:assignment'
    )
    .pipe((assignment: Pr) => assignment, 'assignment', 'pr')
    .pipe(
      async (input: Input, caller: OperationCaller, pr: Pr): Promise<Gate<Assignment>> => {
        const base = admit(input, deps);
        if (!('value' in base)) return base;
        const existing = assignments.read(input.todoId, input.url, input.head)[storedStage(input)];
        if (existing && !sameCodingWorkRef(existing.write, base.value.write))
          return refuse('The author changed after assignment; resolve the existing actors first.');
        if (input.stage === 'verify')
          return existing ? { value: existing } : startActor(input, caller, base.value, pr);
        const provenance = deps.ledger.reviewerPolicy(repoName(input), pr.body, {
          kind: 'human',
          id: 'provenance-check',
        });
        if (!provenance.qualifies) return refuse(provenance.reason);
        const policy = deps.ledger.policy(repoName(input));
        const reviewBot = policy.crossModelReview ? undefined : policy.reviewBot;
        if (
          existing &&
          (existing.bot?.toLowerCase() ?? null) !== (reviewBot?.toLowerCase() ?? null)
        )
          return refuse(
            'Review configuration changed after assignment; resolve it before continuing.'
          );
        let started: Gate<Assignment> | undefined;
        const route = await deps.review(
          { head: input.head, reviews: [], reviewBot },
          {
            startReviewer: async () => {
              started =
                existing && !existing.bot
                  ? { value: existing }
                  : await startActor(input, caller, base.value, pr);
              return 'value' in started ? started.value.ref!.id : '';
            },
          }
        );
        return route.kind === 'bot' ? { value: { ...base.value, bot: route.login } } : started!;
      },
      ['input', 'caller', 'pr'],
      'result:assignment'
    )
    .pipe(
      async (input: Input, caller: OperationCaller, assignment: Assignment) => {
        const existing = assignments.read(input.todoId, input.url, input.head)[storedStage(input)];
        if (existing) return { ok: true, assignment: existing };
        if (await assignments.recordLater(input.todoId, storedStage(input), assignment))
          return { ok: true, assignment };
        if (assignment.ref && assignment.actor?.kind === 'agent')
          await deps.invoke('work.stop', { ref: assignment.ref }, caller);
        return {
          ok: false,
          reason: 'The head or assignment changed; read it again before continuing.',
        };
      },
      ['input', 'caller', 'assignment'],
      'assignment'
    )
    .onExit((_exit, { lockedTodo }) => {
      if (typeof lockedTodo === 'string') running.delete(lockedTodo);
    })
    .endAsync('assignment') as (
    input: Input,
    caller: OperationCaller
  ) => Promise<{ ok: true; assignment: Assignment } | Failure>;
  return defineOperation({
    name: 'neo.coding.assign',
    description: neoToolDescription('neo.coding.assign'),
    inputSchema: Input,
    resultSchema: z.union([
      z.object({
        ok: z.literal(true),
        assignment: Assignment,
        reviewHandoff: CodingReviewHandoff.optional(),
      }),
      z.object({ ok: z.literal(false), reason: z.string() }),
    ]),
    policy: { safetyClass: 'mutate', roles: ['neo'] },
    execute: (input, caller) => assign(input, caller),
  });
}
