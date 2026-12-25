import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CODEX_WORKER_INSTRUCTIONS,
  CODING_VERIFY_BRIEF,
  NEO_NON_CODING_FILES,
  NEO_WORK_GOAL,
  NEO_WORK_GOAL_MERGE,
  NEO_WORK_GOAL_PR_EVENTS,
  QA_SYSTEM_CONTRACT,
  REVIEWER_SYSTEM_CONTRACT,
} from '@hyperneo/prompts';
import { claudeRelayPrompt } from '../../../../src/lib/drivers/claude-desktop-adapter.ts';
import { neoWorkerReply } from '../../../../src/lib/neo/driver-work.ts';
import { registerOperationMcpTools } from '../../../../src/lib/operations/mcp-server.ts';
import { createOperationRegistry } from '../../../../src/lib/operations/registry.ts';
import { WORK_MESSAGE_MAX } from '../../../../src/lib/drivers/work-operations.ts';
import { replyMessageBodyLength } from '../../../../src/lib/messaging/session-reply.ts';
import {
  addWorkerTodo,
  createWorkerDispatchHarness,
  measurePlanCheckSample,
  measureQuestionFallback,
  measureStageAssignments,
  measureWaitingReply,
  measureWakeSample,
  measureWorkerMessage,
  sampleMemories,
  sizedText,
  WORKER_FIXTURE_HEAD,
  WORKER_FIXTURE_PR,
  type WorkerDispatchHarness,
} from '../../helpers/worker-message-fixtures.ts';

const websiteTask = sizedText(
  'Build a responsive landing page for the garden club with a hero section, an event schedule, and a contact form. Match the existing color palette and verify the layout on desktop and mobile viewports.',
  718
);
const codingTask = sizedText(
  `Fix the session loader in ${WORKER_FIXTURE_PR} so a stale cache entry cannot replace the fresh session row. Add a regression test for the race and verify the merge gate.`,
  1040
);
const continuation = sizedText(
  'Continue with the next slice: wire the verified loader fix into the release branch, keep the regression test, and report the pull request URL when it is open.',
  367
);
const releaseNotesTask = 'Move the downloaded release notes PDF into the project documents folder.';
const desktopApp = { bundleId: 'com.apple.finder', name: 'Finder' };
const snapshotDir = join(import.meta.dirname, '__snapshots__', 'worker-message-pins');

const normalizeMessage = (message: string) =>
  message
    .replace(/^(Todo dispatch: [0-9a-f-]+\/)\d+$/m, '$1<claimed-at>')
    .replace(/^Worker delivery: [0-9a-f-]{36}$/m, 'Worker delivery: <uuid>');

function expectMessageSnapshot(name: string, message: string): void {
  const path = join(snapshotDir, `${name}.txt`);
  const actual = normalizeMessage(message);
  if (process.env.UPDATE_WORKER_SNAPSHOTS === '1') {
    mkdirSync(snapshotDir, { recursive: true });
    writeFileSync(path, actual);
  }
  expect(existsSync(path), `Missing worker message snapshot ${name}.txt`).toBe(true);
  expect(actual).toBe(readFileSync(path, 'utf8'));
}

const sumSections = (measurement: ReturnType<typeof measureWorkerMessage>) =>
  measurement.sections.reduce((sum, section) => sum + section.utf8, 0);

const sectionBytes = (measurement: ReturnType<typeof measureWorkerMessage>, name: string) =>
  measurement.sections.find((section) => section.name === name)?.utf8 ?? 0;

const addedBytes = (
  measurement: ReturnType<typeof measureWorkerMessage>,
  names: readonly string[]
) => names.reduce((sum, name) => sum + sectionBytes(measurement, name), 0);

const WORKER_ADDED_BUDGETS = {
  ordinary: 2_000,
  coding: 3_700,
  review: 4_000,
  verify: 4_000,
  planCheck: 1_200,
} as const;

const ORDINARY_ADDED_SECTIONS = [
  'Ownership',
  'Done-when condition',
  'Remaining-work rule',
  'Artifact and folder note',
  'Runtime identity and PR copy rules',
] as const;

const CODING_ADDED_SECTIONS = [
  'Checkout and worktree brief',
  'Coding rules',
  'Merge guidance',
  'PR events',
  'Repository merge policies',
  'Runtime identity and PR copy rules',
  'Codex driver instructions',
] as const;

let harness: WorkerDispatchHarness | undefined;
afterEach(() => {
  harness?.cleanup();
  harness = undefined;
});

const openHarness = () =>
  (harness = createWorkerDispatchHarness({ memories: sampleMemories(1086) }));

describe('worker message start pins', () => {
  test('website start delivers the whole task with measured sections summing to the 5,025-byte slim baseline', async () => {
    const h = openHarness();
    const message = await h.start(
      addWorkerTodo(h, {
        id: '11111111-1111-4111-8111-111111111111',
        title: 'Garden club website',
        instruction: websiteTask,
      })
    );
    const measured = measureWorkerMessage(message, { task: websiteTask });
    expect(sumSections(measured)).toBe(Buffer.byteLength(message));
    expect(measured.totalUtf8).toBe(5025);
    expect(measured.utf16).toBe(5007);
    expect(measured.utf16).toBeLessThanOrEqual(WORK_MESSAGE_MAX);
    expect(sectionBytes(measured, 'Task')).toBe(Buffer.byteLength(websiteTask));
    expect(sectionBytes(measured, 'Computer-use desktop guide')).toBe(0);
    expect(sectionBytes(measured, 'Delegation worker preferences')).toBe(1540);
    expect(sectionBytes(measured, 'Repository merge policies')).toBe(0);
    expect(sectionBytes(measured, 'Ownership')).toBe(81);
    expect(sectionBytes(measured, 'Artifact and folder note')).toBe(435);
    expect(addedBytes(measured, ORDINARY_ADDED_SECTIONS)).toBe(618);
    expect(addedBytes(measured, ORDINARY_ADDED_SECTIONS)).toBeLessThanOrEqual(
      WORKER_ADDED_BUDGETS.ordinary
    );
    expect(message.split(NEO_WORK_GOAL)).toHaveLength(2);
    expect(message.split(NEO_NON_CODING_FILES)).toHaveLength(2);
    expect(sectionBytes(measured, 'Reply and blocker rules')).toBe(1029);
    expect(message).toContain(websiteTask);
    expectMessageSnapshot('website', message);
  });

  test('a one-line coding start fits well under the 20,000-unit limit on every adapter', async () => {
    const h = openHarness();
    const shortTask = 'Fix the stale cache entry in the session loader and open a PR.';
    const expectedUtf16: Record<string, number> = {
      'claude-code': 7834,
      'codex-desktop': 7959,
      hyperneo: 7318,
    };
    for (const [index, adapter] of ['claude-code', 'codex-desktop', 'hyperneo'].entries()) {
      const message = await h.start(
        addWorkerTodo(h, {
          id: `77777777-7777-4777-8777-77777777777${index}`,
          title: 'Fix the session loader',
          instruction: shortTask,
          adapter,
          check: { pack: 'coding', kind: 'pr_merged', params: { urls: [WORKER_FIXTURE_PR] } },
        })
      );
      const measured = measureWorkerMessage(message, { task: shortTask });
      expect(sumSections(measured)).toBe(Buffer.byteLength(message));
      expect(measured.utf16).toBe(expectedUtf16[adapter]);
      expect(measured.utf16).toBeLessThanOrEqual(WORK_MESSAGE_MAX - 3_000);
      expect(sectionBytes(measured, 'Computer-use desktop guide')).toBe(0);
      expect(sectionBytes(measured, 'Delegation worker preferences')).toBe(1540);
      expect(addedBytes(measured, CODING_ADDED_SECTIONS)).toBeLessThanOrEqual(
        WORKER_ADDED_BUDGETS.coding
      );
      expect(message).toContain('example/project merge policy: review_bot');
      expect(message).toContain(shortTask);
    }
  });

  test('Codex coding start delivers the whole brief under the 20,000-unit limit', async () => {
    const h = openHarness();
    const todo = addWorkerTodo(h, {
      id: '22222222-2222-4222-8222-222222222222',
      title: 'Fix the session loader',
      instruction: codingTask,
      adapter: 'codex-desktop',
      check: { pack: 'coding', kind: 'pr_merged', params: { urls: [WORKER_FIXTURE_PR] } },
    });
    const message = await h.start(todo);
    const measured = measureWorkerMessage(message, { task: codingTask });
    expect(sumSections(measured)).toBe(Buffer.byteLength(message));
    expect(measured.totalUtf8).toBe(8905);
    expect(measured.utf16).toBe(8883);
    expect(measured.utf16).toBeLessThanOrEqual(WORK_MESSAGE_MAX);
    expect(sectionBytes(measured, 'Computer-use desktop guide')).toBe(0);
    expect(sectionBytes(measured, 'Delegation worker preferences')).toBe(1540);
    expect(sectionBytes(measured, 'Ownership')).toBe(81);
    expect(sectionBytes(measured, 'Artifact and folder note')).toBe(435);
    expect(message.split(NEO_WORK_GOAL)).toHaveLength(2);
    expect(message.split(NEO_NON_CODING_FILES)).toHaveLength(2);
    expect(sectionBytes(measured, 'Checkout and worktree brief')).toBe(624);
    expect(sectionBytes(measured, 'Coding rules')).toBe(889);
    expect(sectionBytes(measured, 'Merge guidance')).toBe(1040);
    expect(sectionBytes(measured, 'Reply and blocker rules')).toBe(1029);
    expect(Buffer.byteLength(CODEX_WORKER_INSTRUCTIONS)).toBeLessThanOrEqual(410);
    expect(addedBytes(measured, CODING_ADDED_SECTIONS)).toBe(3494);
    expect(addedBytes(measured, CODING_ADDED_SECTIONS)).toBeLessThanOrEqual(
      WORKER_ADDED_BUDGETS.coding
    );
    expect(message).toContain(codingTask);
    expect(message).toContain(NEO_WORK_GOAL_MERGE);
    expect(message).toContain(NEO_WORK_GOAL_PR_EVENTS);
    expect(message).toContain(neoWorkerReply(todo.id, 'codex-desktop'));
  });

  test('desktop-app todos on Claude and Codex keep the full desktop guide', async () => {
    const h = openHarness();
    const claude = await h.start(
      addWorkerTodo(h, {
        id: '55555555-5555-4555-8555-555555555555',
        title: 'Organize release notes on Claude',
        instruction: releaseNotesTask,
        adapter: 'claude-code',
        desktopApps: [desktopApp],
      })
    );
    const codex = await h.start(
      addWorkerTodo(h, {
        id: '66666666-6666-4666-8666-666666666666',
        title: 'Organize release notes on Codex',
        instruction: releaseNotesTask,
        adapter: 'codex-desktop',
        desktopApps: [desktopApp],
      })
    );
    const claudeMeasured = measureWorkerMessage(claude, { task: releaseNotesTask });
    const codexMeasured = measureWorkerMessage(codex, { task: releaseNotesTask });
    expect(claudeMeasured.totalUtf8).toBe(10987);
    expect(codexMeasured.totalUtf8).toBe(11211);
    expect(sectionBytes(claudeMeasured, 'Computer-use desktop guide')).toBe(5299);
    expect(sectionBytes(codexMeasured, 'Computer-use desktop guide')).toBe(5299);
    for (const measured of [claudeMeasured, codexMeasured]) {
      expect(sumSections(measured)).toBe(measured.totalUtf8);
      expect(sectionBytes(measured, 'Delegation manual and preferences')).toBe(2790);
      expect(measured.utf16).toBeLessThanOrEqual(WORK_MESSAGE_MAX);
    }
    expectMessageSnapshot('desktop-app-claude', claude);
    expectMessageSnapshot('desktop-app-codex', codex);
  });

  test('local HyperNeo desktop template uses the short preference guide without provenance or folder notes', async () => {
    const h = openHarness();
    const templateTask = `Finish when The requested result is verified\n\n${releaseNotesTask}`;
    const message = await h.start(
      addWorkerTodo(h, {
        id: '44444444-4444-4444-8444-444444444444',
        title: 'Sort the Downloads folder',
        instruction: releaseNotesTask,
        adapter: 'hyperneo',
        desktopApps: [desktopApp],
      })
    );
    const measured = measureWorkerMessage(message, { task: templateTask });
    expect(sumSections(measured)).toBe(Buffer.byteLength(message));
    expect(measured.totalUtf8).toBe(1514);
    expect(sectionBytes(measured, 'Delegation preferences')).toBe(1330);
    expect(sectionBytes(measured, 'Computer-use desktop guide')).toBe(0);
    expect(sectionBytes(measured, 'Runtime identity and PR copy rules')).toBe(0);
    expect(sectionBytes(measured, 'Artifact and folder note')).toBe(0);
    expect(h.calls.find((call) => call.name === 'work.start')?.workerTemplate).toBe(
      'worker.desktop'
    );
    expectMessageSnapshot('desktop-template', message);
  });

  test('review brief and Verify assignments pin the delivered stage prompts and exact PR head', async () => {
    const h = openHarness();
    const stages = await measureStageAssignments(h);
    const review = measureWorkerMessage(stages[0]!.message);
    const verify = measureWorkerMessage(stages[1]!.message);
    expect(sumSections(review)).toBe(Buffer.byteLength(stages[0]!.message));
    expect(sumSections(verify)).toBe(Buffer.byteLength(stages[1]!.message));
    expect(review.totalUtf8).toBe(4985);
    expect(review.utf16).toBe(4983);
    expect(sectionBytes(review, 'Review brief')).toBe(3809);
    expect(sectionBytes(review, 'Review brief')).toBeLessThanOrEqual(WORKER_ADDED_BUDGETS.review);
    expect(Buffer.byteLength(CODING_VERIFY_BRIEF)).toBeLessThanOrEqual(WORKER_ADDED_BUDGETS.verify);
    expect(sectionBytes(verify, 'Verify brief')).toBe(3876);
    expect(sectionBytes(verify, 'Verify brief')).toBeLessThanOrEqual(WORKER_ADDED_BUDGETS.verify);
    expect(verify.totalUtf8).toBe(5177);
    expect(verify.utf16).toBe(5177);
    expect(sectionBytes(review, 'Runtime identity and PR copy rules')).toBe(354);
    expect(sectionBytes(verify, 'Runtime identity and PR copy rules')).toBe(255);
    expect(sectionBytes(verify, 'Codex driver instructions')).toBe(223);
    expect(stages[0]!.message).not.toContain(REVIEWER_SYSTEM_CONTRACT);
    expect(stages[0]!.message).not.toContain('{{');
    expect(stages[0]!.message).toContain('A new PR head needs a new assignment and verdict.');
    for (const stage of stages) {
      expect(stage.message).toContain(WORKER_FIXTURE_HEAD);
    }
    expect(stages[1]!.message).toContain('## Coding-pack Verify brief');
    expect(stages[1]!.message).not.toContain(QA_SYSTEM_CONTRACT);
    expect(stages[1]!.message).toContain('.git/hyperneo-stage-contract.md');
    expect(stages[1]!.message).toContain('mandatory first read');
    expect(stages[1]!.message).toContain("repository's `.claude/skills/verify/SKILL.md`");
    expect(stages[1]!.message).toContain('gh pr checks');
    expect(stages[1]!.message).not.toContain('{{');
    expect(stages[1]!.message).toContain(
      'A rebase or any new PR head needs a new assignment and verdict.'
    );
    expectMessageSnapshot('review', stages[0]!.message);
    expectMessageSnapshot('verify', stages[1]!.message);
  });
});

describe('worker message size limit', () => {
  test('a CJK task making the joined reply body exactly 20,000 units arrives whole', async () => {
    const h = openHarness();
    await h.start(
      addWorkerTodo(h, {
        id: '11111111-1111-4111-8111-111111111111',
        title: 'CJK boundary',
        instruction: '界',
      })
    );
    const probeBody = String(h.calls.at(-1)!.input.message);
    const task = '界'.repeat(WORK_MESSAGE_MAX - replyMessageBodyLength(probeBody) + 1);
    const message = await h.start(
      addWorkerTodo(h, {
        id: '22222222-2222-4222-8222-222222222222',
        title: 'CJK boundary',
        instruction: task,
      })
    );
    expect(replyMessageBodyLength(String(h.calls.at(-1)!.input.message))).toBe(WORK_MESSAGE_MAX);
    expect(message).toContain(task);
  });

  test('one more CJK unit refuses the start before any send with message_too_large and both counts', async () => {
    const h = openHarness();
    await h.start(
      addWorkerTodo(h, {
        id: '11111111-1111-4111-8111-111111111111',
        title: 'CJK boundary',
        instruction: '界',
      })
    );
    const probeBody = String(h.calls.at(-1)!.input.message);
    const exactTask = '界'.repeat(WORK_MESSAGE_MAX - replyMessageBodyLength(probeBody) + 1);
    await h.start(
      addWorkerTodo(h, {
        id: '22222222-2222-4222-8222-222222222222',
        title: 'CJK boundary',
        instruction: exactTask,
      })
    );
    const exactBody = String(h.calls.at(-1)!.input.message);
    expect(replyMessageBodyLength(exactBody)).toBe(WORK_MESSAGE_MAX);
    const before = h.calls.length;
    const todo = addWorkerTodo(h, {
      id: '33333333-3333-4333-8333-333333333333',
      title: 'CJK boundary',
      instruction: `${exactTask}界`,
    });
    const outcome = await h.runner.start(todo.id);
    const expectedUtf8 = Buffer.byteLength(exactBody) + 3;
    expect(outcome).toMatchObject({
      ok: true,
      todo: { state: 'blocked', blockedBy: 'failure' },
    });
    if (!('todo' in outcome)) throw new Error('Expected a todo outcome');
    expect(outcome.todo.blockedReason).toContain('message_too_large');
    expect(outcome.todo.blockedReason).toContain('20001');
    expect(outcome.todo.blockedReason).toContain(`${expectedUtf8}`);
    expect(h.calls.slice(before).filter((call) => call.name === 'work.start')).toEqual([]);
  });

  test('an oversized proceed refuses before queueing or sending', async () => {
    const h = openHarness();
    const todo = addWorkerTodo(h, {
      id: '11111111-1111-4111-8111-111111111111',
      title: 'Continue boundary',
      instruction: 'Sort the release notes.',
    });
    await h.start(todo);
    const before = h.calls.length;
    const outcome = await h.runner.proceed(todo.id, '界'.repeat(WORK_MESSAGE_MAX));
    expect(outcome).toMatchObject({ ok: false });
    if (outcome.ok) throw new Error('Expected a rejection');
    expect(outcome.reason).toContain('message_too_large');
    expect(h.calls.slice(before).filter((call) => call.name === 'work.send')).toEqual([]);
  });
});

describe('measurePlanCheckSample', () => {
  test('plan check brief keeps the plan JSON and reporting contract whole', () => {
    const sample = measurePlanCheckSample();
    const measured = measureWorkerMessage(sample.message, { plan: sample.plan });
    expect(sumSections(measured)).toBe(Buffer.byteLength(sample.message));
    expect(measured.totalUtf8).toBe(1921);
    expect(measured.totalUtf8 - Buffer.byteLength(sample.plan)).toBeLessThanOrEqual(
      WORKER_ADDED_BUDGETS.planCheck
    );
    expect(
      Math.abs(sectionBytes(measured, 'Plan-check rubric and reporting') - 1049)
    ).toBeLessThanOrEqual(50);
    expect(measured.utf16).toBeLessThanOrEqual(WORK_MESSAGE_MAX);
    expect(sectionBytes(measured, 'Plan and step facts')).toBe(Buffer.byteLength(sample.plan));
    expect(sample.message).toContain('--check pass|fail');
    expectMessageSnapshot('plan-check', sample.message);
  });
});

describe('measureWakeSample', () => {
  test('scheduled wake wraps the escaped note in a daemon-note tag', async () => {
    const message = await measureWakeSample();
    const measured = measureWorkerMessage(message);
    expect(message).toBe(
      '<daemon-note kind="scheduled_wake">\nCheck the release PR\n</daemon-note>'
    );
    expect(measured.totalUtf8).toBe(71);
    expect(sumSections(measured)).toBe(71);
    expectMessageSnapshot('wake', message);
  });
});

describe('claudeRelayPrompt', () => {
  test('Claude relay keeps its fixed wrapper overhead pinned', () => {
    expect(Buffer.byteLength(claudeRelayPrompt('"worker-1"', 'hello')) - 14).toBe(354);
  });
});

describe('continue and reply pins', () => {
  test('continue delivers only the delivery marker and Neo continuation text', async () => {
    const h = openHarness();
    const todo = addWorkerTodo(h, {
      id: '44444444-4444-4444-8444-444444444444',
      title: 'Sort the Downloads folder',
      instruction: releaseNotesTask,
      adapter: 'hyperneo',
      desktopApps: [desktopApp],
    });
    await h.start(todo);
    const before = h.calls.length;
    const outcome = await h.runner.proceed(todo.id, continuation);
    expect(outcome).toMatchObject({ ok: true, sent: { delivered: true } });
    const sent = h.calls.slice(before).find((call) => call.name === 'work.send');
    const message = String(sent!.input.message);
    const measured = measureWorkerMessage(message, { task: continuation });
    expect(message).toMatch(/^Worker delivery: [0-9a-f-]{36}\n/);
    expect(measured.totalUtf8).toBe(379);
    expect(sectionBytes(measured, 'Delivery marker')).toBe(54);
    expect(sectionBytes(measured, 'Task')).toBe(325);
    expect(sectionBytes(measured, 'Computer-use desktop guide')).toBe(0);
    expectMessageSnapshot('continue', message);
  });

  test('a failed report call falls back to a question report holding the assigned todo', async () => {
    const h = openHarness();
    const todo = addWorkerTodo(h, {
      id: '77777777-7777-4777-8777-777777777777',
      title: 'Deploy the release',
      instruction: 'Deploy the release once approved.',
      adapter: 'hyperneo',
    });
    await h.start(todo);
    const tools = new Map<
      string,
      (args: unknown) => Promise<{ isError?: boolean; content: { text: string }[] }>
    >();
    registerOperationMcpTools(
      (name, _description, _schema, handler) => tools.set(name, handler as never),
      createOperationRegistry([]),
      () => ({ sessionId: 'worker-1' }),
      undefined,
      'worker',
      () => undefined
    );
    const failed = await tools.get('report')!({
      kind: 'question',
      text: 'The deployment is ready to start.',
      question: {
        title: 'Should the rollout wait for the staging check?',
        options: ['Wait for staging', 'Roll out now'],
        language: 'en',
      },
    });
    expect(failed.isError).toBe(true);
    expect(failed.content[0]!.text).toContain('Report needs an active task');
    const started = h.calls.find((call) => call.name === 'work.start')?.input.message;
    expect(String(started)).toContain(
      `If report fails or cannot find your assignment, send the same via message.send to the sending Neo with todoId: "${todo.id}" inside question.`
    );
    const fallback = await measureQuestionFallback(h, todo);
    expect(fallback.staged).toBe(true);
    expect(fallback.workerQuestion).toMatchObject({
      kind: 'question',
      title: 'Should the rollout wait for the staging check?',
      options: ['Wait for staging', 'Roll out now'],
      language: 'en',
    });
    expect(h.sessions.readNudge(todo.id)?.blockerReport?.triagedAt).toBeDefined();
  });

  test('multi-PR waiting reply resolves every listed pull request through the coding pack', () => {
    const h = openHarness();
    expect(neoWorkerReply('todo-1', 'claude-code')).toContain(
      'Blocked (waiting): <PR URL> [<PR URL> ...]\nSeparate multiple PR URLs with spaces'
    );
    const waiting = measureWaitingReply(h);
    expect(waiting.parsed).toEqual({
      kind: 'waiting',
      reason:
        'https://github.com/example/project/pull/11 https://github.com/example/project/pull/12',
      until: {
        pack: 'coding',
        kind: 'pr_merged',
        params: {
          urls: [
            'https://github.com/example/project/pull/11',
            'https://github.com/example/project/pull/12',
          ],
        },
      },
    });
  });
});
