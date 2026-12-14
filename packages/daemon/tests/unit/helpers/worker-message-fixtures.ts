import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { WorkRefSchema } from '../../../src/lib/drivers/types.ts';
import { createOperationRegistry, defineOperation } from '../../../src/lib/operations/registry.ts';
import {
  CODEX_WORKER_INSTRUCTIONS,
  NEO_NON_CODING_FILES,
  NEO_PACK_CODING_WORKER_RULES,
  NEO_PACK_CODING_WORKTREE_BRIEF,
  NEO_PACK_COMPUTER_USE_WORKER_GUIDANCE,
  NEO_PACK_DELEGATION_INSTRUCTIONS,
  NEO_PACK_DELEGATION_WORKER,
  NEO_WORK_BLOCKER,
  NEO_WORK_GOAL,
  NEO_WORK_GOAL_MERGE,
  NEO_WORK_GOAL_PR_EVENTS,
  NEO_WORK_GOAL_REMAINING,
  QA_SYSTEM_CONTRACT,
  REVIEWER_SYSTEM_CONTRACT,
} from '@hyperneo/prompts';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { createCodexDesktopAdapter } from '../../../src/lib/drivers/codex-desktop-adapter.ts';
import { startWork } from '../../../src/lib/drivers/work-operations.ts';
import { WORK_MESSAGE_MAX } from '../../../src/lib/drivers/work-operations.ts';
import { createCodingAssignmentOperation } from '../../../src/lib/neo/packs/coding/assign-operation.ts';
import { runCodingReview } from '../../../src/lib/neo/packs/coding/review.ts';
import { neoPlanCheckBrief } from '../../../src/lib/neo/todo-follow-up.ts';
import { parseNeoWorkerBlocker } from '../../../src/lib/neo/worker-blocker.ts';
import { stageNeoWorkerQuestion } from '../../../src/lib/neo/question-operations.ts';
import { createScheduleDelivery } from '../../../src/lib/scheduler/session-schedule-delivery.ts';
import { SessionScheduler } from '../../../src/lib/scheduler/session-schedules.ts';
import { invokeOperation } from '../../../src/lib/operations/invoke.ts';
import { createTestDb } from '../../helpers/database.ts';
import { createCodingPack } from '../../../src/lib/neo/packs/coding/pack.ts';
import { CodingPrEventRepository } from '../../../src/lib/neo/packs/coding/pr-events.ts';
import { CodingPrLedgerRepository } from '../../../src/lib/neo/packs/coding/pr-ledger.ts';
import { CodingPrSweepRepository } from '../../../src/lib/neo/packs/coding/pr-sweep.ts';
import { createCodingPackTables } from '../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import { CodingTodoPrRepository } from '../../../src/lib/neo/packs/coding/todo-prs.ts';
import { createComputerUsePack } from '../../../src/lib/neo/packs/computer-use/pack.ts';
import { createDelegationPack } from '../../../src/lib/neo/packs/delegation/pack.ts';
import { neoStartPlace } from '../../../src/lib/neo/start-place.ts';
import { createCodingStartPlacePolicy } from '../../../src/lib/neo/packs/coding/start-place.ts';
import { createNeoTodoRunner } from '../../../src/lib/neo/todo-runner.ts';
import { createTables, runMigrations } from '../../../src/storage/schema/index.ts';
import { Database } from '../../../src/storage/sqlite-compat.ts';
import { gatewayFor } from '../../../src/storage/db-gateway/db-gateway.ts';
import { NeoAskTodoRepository } from '../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../src/storage/repositories/neo-todo-session-repository.ts';
import { recordedWorkInvoke } from './recorded-work-invoke.ts';
import type { OperationOutcome } from '../../../src/lib/operations/invoke.ts';

export const WORKER_FIXTURE_REPO = 'example/project';
export const WORKER_FIXTURE_PR = `https://github.com/${WORKER_FIXTURE_REPO}/pull/7`;
export const WORKER_FIXTURE_HEAD = 'a'.repeat(40);

const completed = (value: unknown): OperationOutcome => ({ kind: 'completed', value });

export interface WorkerDispatchHarness {
  db: Database;
  root: string;
  store: NeoAskTodoRepository;
  sessions: NeoTodoSessionRepository;
  codingPack: ReturnType<typeof createCodingPack>;
  runner: ReturnType<typeof createNeoTodoRunner>;
  calls: { name: string; input: Record<string, unknown>; workerTemplate?: string }[];
  deliveries: string[];
  deliverStart: (
    caller: Parameters<typeof startWork>[3],
    input: Record<string, unknown>,
    policy?: Parameters<typeof neoStartPlace>[0]['policy']
  ) => Promise<OperationOutcome>;
  start(todo: NeoTodo): Promise<string>;
  cleanup(): void;
}

export function createWorkerDispatchHarness(
  options: { memories?: { key: string; content: string }[]; model?: string; effort?: string } = {}
): WorkerDispatchHarness {
  const root = mkdtempSync(join(tmpdir(), 'worker-message-'));
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  createCodingPackTables(db);
  db.prepare(
    "INSERT INTO neo_conversation (singleton,id,created_at) VALUES (1,'conversation',0)"
  ).run();
  const store = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  store.openMatter({
    id: 'ask',
    projectId: null,
    sessionId: 'neo:root',
    originMessageId: 'm1',
    title: 'Synthetic website and coding work',
    request: 'Build the website and fix the loader.',
    createdAt: 1,
  });
  const prLedger = new CodingPrLedgerRepository(db);
  db.prepare(
    "INSERT OR REPLACE INTO neo_pack_preferences VALUES ('coding','repo','example/project','mergePolicy',?,'human',1)"
  ).run(JSON.stringify('review_bot'));
  const codingPack = createCodingPack({
    database: () => db,
    readPrs: async () => [],
    projectRepos: () => [WORKER_FIXTURE_REPO],
    prLedger,
    prEvents: new CodingPrEventRepository(db),
    prSweep: new CodingPrSweepRepository(db),
    todoPrs: new CodingTodoPrRepository(db),
    attend: async () => true,
    prSweepDeps: { tell: async () => true, wake: async () => true, neoSessionId: () => 'neo:root' },
  });
  const packs = () => [codingPack, createComputerUsePack(), createDelegationPack(() => db)];
  const calls: WorkerDispatchHarness['calls'] = [];
  const gateway = gatewayFor(db);
  const admitPlace = neoStartPlace({
    db,
    machine: hostname(),
    workspaceRoot: join(root, 'home', 'HyperNeo'),
    policy: createCodingStartPlacePolicy(db),
  });
  const codex = createCodexDesktopAdapter({
    statePath: join(root, 'codex-state.sqlite'),
    readSnapshot: async () => ({ roots: [], folders: [], threads: [] }),
    worktreesDir: join(root, 'codex-worktrees'),
    machine: hostname(),
    now: () => 1_700_000_000_000,
    spawn: () => ({
      stdout: null,
      stderr: new Response('').body,
      exited: Promise.resolve(0),
      exitCode: 0,
      kill: () => {},
    }),
    appServer: async () => {
      throw new Error('Unexpected shared Codex server');
    },
    bootstrapServer: async () => ({
      call: async (method, params) => {
        if (method === 'model/list')
          return {
            data: [
              {
                id: 'sol-catalog-entry',
                model: options.model ?? 'gpt-6.1-sol',
                displayName: 'GPT-6.1 Sol',
                isDefault: true,
                supportedReasoningEfforts: [{ reasoningEffort: options.effort ?? 'high' }],
              },
            ],
            nextCursor: null,
          };
        if (method === 'thread/start')
          return {
            thread: { id: 'thread-1' },
            model: options.model ?? 'gpt-6.1-sol',
            reasoningEffort: options.effort ?? 'high',
          };
        if (method === 'thread/name/set') return {};
        throw new Error(`Unexpected Codex call ${method}: ${JSON.stringify(params)}`);
      },
      close: () => {},
    }),
    prepareDesktopProject: async () => 'project-1',
    startDesktopTurn: async (_threadId, request) => {
      const input = request.input as { text: string }[];
      deliveredCodex = input[0]!.text;
      return 'turn-1';
    },
    folderExists: () => true,
    makeFolder: () => {},
    homeDir: join(root, 'home'),
    gitCheckout: async () => null,
    newId: () => 'abcd1234-0000-4000-8000-000000000001',
  });
  let deliveredCodex = '';
  let delivered = '';
  const deliveries: string[] = [];
  const runner = createNeoTodoRunner({
    store,
    sessions,
    packs,
    memories: async () =>
      (options.memories ?? []).map((memory) => ({
        ...memory,
        createdBySession: null,
        createdAt: 1,
        updatedAt: 1,
      })),
    write: gateway.run.bind(gateway),
    limits: () => ({ running: 99, perGroup: 99 }),
    tell: async () => {},
    attend: async () => {},
    changed: () => {},
    invoke: recordedWorkInvoke(sessions.inputs, async (caller, name, input) => {
      calls.push({
        name,
        input,
        ...(caller.workerTemplate ? { workerTemplate: caller.workerTemplate } : {}),
      });
      if (name === 'work.status')
        return completed({
          ok: true,
          value: { status: 'done', lastActivityAt: 1_000, model: 'gpt-6.1-sol', effort: 'high' },
        });
      if (name !== 'work.start') return completed({ ok: true, value: { delivered: true } });
      return deliverStart(caller, input);
    }),
  });
  async function deliverStart(
    caller: Parameters<typeof startWork>[3],
    input: Record<string, unknown>,
    policy?: Parameters<typeof neoStartPlace>[0]['policy']
  ): Promise<OperationOutcome> {
    const placeGate = policy
      ? neoStartPlace({
          db,
          machine: String((input.place as { machine?: string } | undefined)?.machine ?? hostname()),
          workspaceRoot: join(root, 'home', 'HyperNeo'),
          policy,
        })
      : admitPlace;
    const admitted = await placeGate(input as Parameters<typeof admitPlace>[0], caller);
    if ('reason' in admitted)
      return completed({
        ok: false,
        reason: admitted.reason.reason,
        detail: admitted.reason.detail,
      });
    const started = await startWork(
      {
        local: async (request, context) => {
          if (admitted.value.adapter === 'codex-desktop') {
            const result = await codex.start!(request, {
              from: context.from,
              caller: context.caller,
            });
            if (!result.ok) return result;
            delivered = deliveredCodex;
            return {
              ok: true as const,
              value: { ...result.value, model: 'gpt-6.1-sol', effort: 'high' },
            };
          }
          delivered = request.message;
          return {
            ok: true as const,
            value: {
              ref: { adapter: admitted.value.adapter, id: 'worker-1' },
              title: request.title,
              place: request.place,
              status: 'running' as const,
              lastActivityAt: 1_000,
              ...(admitted.value.model ? { model: admitted.value.model } : {}),
              ...(admitted.value.effort ? { effort: admitted.value.effort } : {}),
            },
          };
        },
      },
      admitted.value,
      caller.sessionId ?? 'neo:root',
      caller,
      {
        adapters: () => [],
        remote: {
          list: () => [],
          invoke: async () => {
            throw new Error('Unexpected remote daemon call');
          },
        },
        daemonName: hostname(),
      }
    );
    if (started.ok) deliveries.push(delivered);
    return started.ok
      ? completed({ ok: true, value: started.value })
      : completed({ ok: false, reason: started.reason, detail: started.detail });
  }
  return {
    db,
    root,
    store,
    sessions,
    codingPack,
    runner,
    calls,
    deliveries,
    deliverStart,
    start: async (todo) => {
      delivered = '';
      const outcome = await runner.start(todo.id);
      if (!('todo' in outcome) || outcome.todo.state !== 'doing')
        throw new Error(`Start failed: ${JSON.stringify(outcome)}`);
      return delivered;
    },
    cleanup: () => {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export function sampleMemories(targetBytes: number): { key: string; content: string }[] {
  const keys = ['ci-runs-tests', 'verify-before-claiming', 'small-pr-slices'];
  const contents = [
    'Let CI run the daemon test suite instead of running every shard on the laptop.',
    'Check the live branch and current code before claiming a behavior is present or absent.',
    'Keep each pull request to one purpose so review stays fast and easy to revert.',
  ];
  const memories = keys.map((key, index) => ({ key, content: contents[index]! }));
  const header = "Neo's saved memories that may apply to this task:\n";
  const render = () => `${header}${memories.map((m) => `- ${m.key}: ${m.content}`).join('\n')}`;
  const extra = Buffer.byteLength(render()) - targetBytes;
  if (extra < 0) {
    let remaining = -extra;
    for (let round = 0; remaining > 0 && round < 20; round += 1) {
      for (const memory of memories) {
        if (remaining <= 0) break;
        const step = Math.min(remaining, 40);
        memory.content += ` ${'Keep notes concise.'.repeat(4).slice(0, step)}`;
        remaining -= step;
      }
    }
  } else if (extra > 0) {
    memories[2]!.content = memories[2]!.content.slice(0, memories[2]!.content.length - extra);
  }
  return memories;
}

export function sizedText(base: string, targetBytes: number): string {
  if (Buffer.byteLength(base) >= targetBytes) return base;
  const details =
    ' Keep the change scoped to the named surface, preserve existing behavior for other callers, and record the exact command and observed result for each acceptance check.';
  let text = base;
  while (Buffer.byteLength(text) + Buffer.byteLength(details) <= targetBytes - 20) text += details;
  const short = ' Verify the affected flows end to end and keep the diff focused.';
  while (Buffer.byteLength(text) + Buffer.byteLength(short) <= targetBytes) text += short;
  return text;
}

export async function measureStageAssignments(harness: WorkerDispatchHarness) {
  const { db, root } = harness;
  const project = join(root, 'project');
  mkdirSync(project);
  execFileSync('git', ['init', '-q', project]);
  execFileSync('git', [
    '-C',
    project,
    'remote',
    'add',
    'origin',
    'https://github.com/example/project.git',
  ]);
  const prJson = join(root, 'pr.json');
  writeFileSync(
    prJson,
    JSON.stringify({
      body: 'Agent: gpt-6-sol (effort: high) via codex-desktop',
      headRefOid: WORKER_FIXTURE_HEAD,
      state: 'OPEN',
    })
  );
  const gh = join(root, 'gh');
  writeFileSync(
    gh,
    `#!${process.execPath}\nimport{readFileSync}from'node:fs';if(process.argv[2]!=='pr'||process.argv[3]!=='view')process.exit(1);process.stdout.write(readFileSync(${JSON.stringify(prJson)},'utf8'));`,
    { mode: 0o700 }
  );
  chmodSync(gh, 0o700);
  db.exec(
    "INSERT INTO neo_concerns (id,title,summary,context,revision,created_at,updated_at) VALUES ('project','Example','','',1,1,1)"
  );
  const alias = db.prepare('INSERT INTO neo_project_workspaces (alias, project_id) VALUES (?, ?)');
  alias.run('repository:github.com/example/project', 'project');
  alias.run(`folder:${hostname()}\u0000${project}`, 'project');
  const todo = addWorkerTodo(harness, {
    id: '33333333-3333-4333-8333-333333333333',
    title: 'Fix the session loader',
    instruction: 'Fix the session loader.',
    adapter: 'codex-desktop',
    check: { pack: 'coding', kind: 'pr_merged', params: { urls: [WORKER_FIXTURE_PR] } },
  });
  harness.db
    .prepare('INSERT OR REPLACE INTO pack_coding_todos (todo_id, repo) VALUES (?, ?)')
    .run(todo.id, WORKER_FIXTURE_REPO);
  const writeRef = { adapter: 'codex-desktop', id: 'author' };
  harness.sessions.bind(todo.id, writeRef, 1);
  harness.store.updateTodo(harness.store.getTodo(todo.id)!, { state: 'doing', startedAt: 1 }, 1);
  const ledger = new CodingPrLedgerRepository(db);
  ledger.stageFacts.observeHead(WORKER_FIXTURE_PR, WORKER_FIXTURE_HEAD, 1);
  const firstDelivery = harness.deliveries.length;
  const registry = createOperationRegistry([
    createCodingAssignmentOperation({
      db,
      ledger,
      todos: new CodingTodoPrRepository(db),
      review: runCodingReview,
      invoke: async (name, input) => {
        if (name === 'work.stop') return completed({ ok: true, value: { stopped: true } });
        return harness.deliverStart(
          { source: 'internal', sessionId: 'neo:root', role: 'neo' },
          input as Record<string, unknown>,
          createCodingStartPlacePolicy(db)
        );
      },
    }),
  ]);
  const previousPath = process.env.PATH;
  process.env.PATH = `${root}:${previousPath ?? ''}`;
  try {
    const candidates = [
      {
        adapter: 'codex-desktop',
        place: { machine: hostname(), name: 'example/project' },
        model: 'gpt-6.1-sol',
        effort: 'high',
      },
      {
        adapter: 'claude-code',
        place: { machine: hostname(), name: 'example/project' },
        model: 'claude-opus-5-5',
        effort: 'high',
      },
    ];
    for (const stage of ['review', 'verify'] as const) {
      const outcome = await invokeOperation(
        registry,
        'neo.coding.assign',
        {
          todoId: todo.id,
          url: WORKER_FIXTURE_PR,
          head: WORKER_FIXTURE_HEAD,
          acceptanceContract: 'artifact:contract',
          stage,
          candidates,
        },
        { source: 'internal', role: 'neo' }
      );
      if (outcome.kind !== 'completed' || !(outcome.value as { ok: boolean }).ok)
        throw new Error(`Assignment failed: ${JSON.stringify(outcome)}`);
    }
  } finally {
    process.env.PATH = previousPath;
  }
  const delivered = harness.deliveries.slice(firstDelivery);
  return [
    {
      stage: 'review' as const,
      message: delivered[0]!,
      contract: REVIEWER_SYSTEM_CONTRACT,
    },
    { stage: 'verify' as const, message: delivered[1]!, contract: QA_SYSTEM_CONTRACT },
  ];
}

export function measurePlanCheckSample() {
  const plan = JSON.stringify(
    {
      title: 'Split the session loader fix',
      instruction: 'Land the loader fix behind a regression test.',
      doneWhen: 'Both pull requests are merged',
      artifacts: [],
      evidence: null,
      steps: [
        {
          id: 'step-1',
          title: 'Add the regression test',
          instruction: 'Pin the stale-cache race.',
        },
        { id: 'step-2', title: 'Fix the cache swap', instruction: 'Keep the fresh session row.' },
      ],
    },
    null,
    2
  );
  const message = neoPlanCheckBrief(
    {
      id: 'plan',
      title: 'Split the session loader fix',
      instruction: 'Land the loader fix behind a regression test.',
      doneWhen: 'Both pull requests are merged',
      artifacts: [],
      evidence: null,
    } as unknown as NeoTodo,
    [
      { id: 'step-1', title: 'Add the regression test', instruction: 'Pin the stale-cache race.' },
      { id: 'step-2', title: 'Fix the cache swap', instruction: 'Keep the fresh session row.' },
    ] as unknown as NeoTodo[],
    'Check the step checks against the two-PR scope.',
    ['Coding plan facts: 2 steps, 2 pull requests.'],
    { id: 'attempt-1', to: 'neo:root' }
  );
  return { message, plan };
}

export async function measureWakeSample() {
  const db = await createTestDb();
  try {
    const row = new SessionScheduler(db.getDatabase(), db.getJobQueueRepo()).create({
      target: { adapter: 'codex-desktop', id: 'thread-1' },
      sourceKind: 'reminder',
      sourceId: 'release',
      note: 'Check the release PR',
      nudgeEvery: 1,
      cadence: { kind: 'once', at: Date.now() + 60_000 },
      createdBySession: 'neo:root',
    });
    let sent = '';
    const delivery = createScheduleDelivery(db, () =>
      createOperationRegistry([
        defineOperation({
          name: 'work.send',
          description: 'Capture the scheduled wake delivery.',
          inputSchema: z.object({ ref: WorkRefSchema, message: z.string() }),
          resultSchema: z.object({
            ok: z.literal(true),
            value: z.object({ delivered: z.literal(true) }),
          }),
          execute: async (input) => {
            sent = input.message;
            return { ok: true as const, value: { delivered: true as const } };
          },
        }),
      ])
    );
    await delivery.deliver(row, `schedule:${row.id}:1`, row.note!);
    return sent;
  } finally {
    db.close();
  }
}

export async function measureQuestionFallback(
  harness: WorkerDispatchHarness,
  todo: NeoTodo
): Promise<{ staged: boolean; workerQuestion?: unknown }> {
  const ref = { adapter: 'hyperneo', id: 'worker-1' };
  const result = await stageNeoWorkerQuestion(
    harness.store,
    harness.sessions,
    ref,
    {
      todoId: todo.id,
      kind: 'question',
      title: 'Should the rollout wait for the staging check?',
      options: ['Wait for staging', 'Roll out now'],
      language: 'en',
      report: 'The deployment is ready to start.',
    },
    'en',
    async () => 'Desktop action facts are not part of this fixture.',
    () => {}
  );
  return { staged: result.ok, workerQuestion: harness.sessions.readNudge(todo.id)?.workerQuestion };
}

export function measureWaitingReply(harness: WorkerDispatchHarness) {
  const urls = [
    'https://github.com/example/project/pull/11',
    'https://github.com/example/project/pull/12',
  ];
  const reason = urls.join(' ');
  const parsed = parseNeoWorkerBlocker(
    `Both pull requests are open.\nBlocked (waiting): ${reason}`,
    [harness.codingPack]
  );
  return { reason, parsed };
}

export function addWorkerTodo(
  harness: WorkerDispatchHarness,
  options: {
    id: string;
    title: string;
    instruction: string;
    doneWhen?: string;
    check?: NeoTodo['check'];
    adapter?: string;
    desktopApps?: { bundleId: string; name: string }[];
  }
): NeoTodo {
  const todo = harness.store.addTodo(
    options.id,
    'ask',
    {
      approvedAt: 1,
      dependsOn: [],
      title: options.title,
      doneWhen: options.doneWhen ?? 'The requested result is verified',
      check: options.check ?? null,
      instruction: options.instruction,
      named: options.desktopApps ? { desktopControl: true } : null,
    },
    1
  );
  if (options.desktopApps)
    harness.db
      .prepare('UPDATE neo_todos SET desktop_apps = ? WHERE id = ?')
      .run(JSON.stringify(options.desktopApps), todo.id);
  const repoPlace =
    options.check?.pack === 'coding'
      ? { machine: hostname(), folder: join(harness.root, 'repo'), name: 'Repo' }
      : undefined;
  harness.sessions.create(todo.id, {
    verb: 'start',
    adapter: options.adapter ?? 'claude-code',
    ...(repoPlace ? { place: repoPlace, createFolder: true } : {}),
  });
  return harness.store.getTodo(todo.id)!;
}

export interface MeasuredSection {
  name: string;
  utf8: number;
}

export interface WorkerMeasurement {
  sections: MeasuredSection[];
  totalUtf8: number;
  utf16: number;
  limit: number;
}

export function measureWorkerMessage(
  message: string,
  facts: { task?: string; contract?: string; plan?: string } = {}
): WorkerMeasurement {
  const byte = (value: string) => Buffer.byteLength(value);
  const spans: { name: string; start: number; end: number }[] = [];
  let pos = 0;
  const take = (name: string, end: number) => {
    if (end > pos) spans.push({ name, start: pos, end });
    pos = end;
  };
  const lineFrom = (from: number) => {
    const index = message.indexOf('\n', from);
    return index < 0 ? message.length : index + 1;
  };
  const paragraphFrom = (from: number) => {
    const index = message.indexOf('\n\n', from);
    return index < 0 ? message.length : index + 2;
  };
  const line = () => lineFrom(pos);
  const paragraph = () => paragraphFrom(pos);
  const rest = () => message.slice(pos);
  const after = (needle: string, from: number) => {
    const index = message.indexOf(needle, from);
    return index < 0 ? message.length : index + needle.length;
  };
  while (pos < message.length) {
    if (message.startsWith('\n', pos)) {
      let end = pos;
      while (message.startsWith('\n', end)) end += 1;
      take('Separators', end);
    } else if (rest().startsWith('Todo dispatch: ')) take('Dispatch marker', line());
    else if (rest().startsWith('Worker delivery: ')) take('Delivery marker', line());
    else if (rest().startsWith('Worker provenance (last observed runtime identity):'))
      take('Runtime identity and PR copy rules', paragraph());
    else if (rest().startsWith(NEO_PACK_DELEGATION_INSTRUCTIONS))
      take(
        'Delegation manual and preferences',
        paragraphFrom(after('Delegation preferences (data):\n', pos))
      );
    else if (rest().startsWith(NEO_PACK_DELEGATION_WORKER))
      take(
        'Delegation worker preferences',
        paragraphFrom(after('Delegation preferences (data):\n', pos))
      );
    else if (rest().startsWith('These preferences belong to the human.'))
      take('Delegation preferences', paragraphFrom(after('Delegation preferences (data):\n', pos)));
    else if (rest().startsWith(NEO_PACK_COMPUTER_USE_WORKER_GUIDANCE))
      take('Computer-use desktop guide', pos + NEO_PACK_COMPUTER_USE_WORKER_GUIDANCE.length);
    else if (rest().startsWith("Neo's saved memories that may apply to this task:"))
      take('Recalled memories', paragraph());
    else if (facts.contract && rest().startsWith(facts.contract))
      take('Stage contract', pos + facts.contract.length);
    else if (rest().startsWith('## Coding-pack Review brief')) {
      const briefAt = message.indexOf(`\n${NEO_PACK_CODING_WORKTREE_BRIEF}`, pos);
      take('Review brief', briefAt >= 0 ? briefAt : message.length);
    } else if (
      rest().startsWith('Coding-pack Review override') ||
      rest().startsWith('Coding-pack Verify override')
    ) {
      const briefAt = message.indexOf(`\n${NEO_PACK_CODING_WORKTREE_BRIEF}`, pos);
      take('Stage override', briefAt >= 0 ? briefAt : paragraph());
    } else if (rest().startsWith(NEO_PACK_CODING_WORKTREE_BRIEF)) {
      const briefEnd = pos + NEO_PACK_CODING_WORKTREE_BRIEF.length;
      take(
        'Checkout and worktree brief',
        message.startsWith('\n\nCheckout parameters for this task', briefEnd)
          ? lineFrom(briefEnd + 2)
          : briefEnd
      );
    } else if (rest().startsWith('Rules for this work:')) {
      const goalAt = message.indexOf(`\n${NEO_WORK_GOAL}`, pos);
      take('Coding rules and prose (cut at WORK_MESSAGE_MAX)', goalAt >= 0 ? goalAt : paragraph());
    } else if (rest().startsWith('Todo: ') && rest().includes('. Exact head: '))
      take('Stage checkout and acceptance facts', line());
    else if (facts.task && rest().startsWith(facts.task)) {
      take('Task', pos + facts.task.length);
      if (rest().startsWith(`\n\n${NEO_PACK_CODING_WORKER_RULES}`)) {
        take('Separators', pos + 2);
        take('Coding rules', pos + NEO_PACK_CODING_WORKER_RULES.length);
      }
    } else if (rest().startsWith(NEO_PACK_CODING_WORKER_RULES))
      take('Coding rules', pos + NEO_PACK_CODING_WORKER_RULES.length);
    else if (rest().startsWith('When available on hyperneo-operations'))
      take('Operations and human-question prose', paragraph());
    else if (rest().startsWith('Even when told to stay quiet,'))
      take('Operations and human-question prose', paragraph());
    else if (rest().startsWith('Repository merge preferences (data):'))
      take('Repository merge policies', paragraph());
    else if (rest().startsWith(NEO_WORK_GOAL)) take('Ownership', pos + NEO_WORK_GOAL.length);
    else if (rest().startsWith('Done when:\n'))
      take('Done-when condition', lineFrom(lineFrom(pos)));
    else if (rest().startsWith(NEO_WORK_GOAL_MERGE))
      take('Merge guidance', pos + NEO_WORK_GOAL_MERGE.length);
    else if (rest().startsWith(NEO_WORK_GOAL_PR_EVENTS))
      take('PR events', pos + NEO_WORK_GOAL_PR_EVENTS.length);
    else if (rest().startsWith(NEO_WORK_GOAL_REMAINING))
      take('Remaining-work rule', pos + NEO_WORK_GOAL_REMAINING.length);
    else if (rest().startsWith(NEO_WORK_BLOCKER))
      take('Blocker and no-polling rules', pos + NEO_WORK_BLOCKER.length);
    else if (rest().startsWith(NEO_NON_CODING_FILES))
      take('Artifact and folder note', pos + NEO_NON_CODING_FILES.length);
    else if (rest().startsWith(CODEX_WORKER_INSTRUCTIONS))
      take('Codex driver instructions', pos + CODEX_WORKER_INSTRUCTIONS.length);
    else if (facts.plan && rest().startsWith(facts.plan))
      take('Plan and step facts', pos + facts.plan.length);
    else if (
      rest().startsWith('Check whether the recorded steps cover the recorded plan.') &&
      facts.plan
    )
      take('Plan-check rubric and reporting', message.indexOf(facts.plan, pos));
    else if (facts.plan && pos > message.indexOf(facts.plan) + facts.plan.length)
      take('Pack facts and Neo notes', message.length);
    else if (rest().startsWith('<daemon-note kind="scheduled_wake">'))
      take('Scheduled wake note', message.length);
    else take('Other', paragraph());
  }
  const grouped = new Map<string, number>();
  for (const span of spans) {
    const size = byte(message.slice(span.start, span.end));
    grouped.set(span.name, (grouped.get(span.name) ?? 0) + size);
  }
  return {
    sections: [...grouped].map(([name, utf8]) => ({ name, utf8 })),
    totalUtf8: byte(message),
    utf16: message.length,
    limit: WORK_MESSAGE_MAX,
  };
}
