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
  WORKER_FIXTURE_PR,
  type WorkerDispatchHarness,
} from '../tests/unit/helpers/worker-message-fixtures.ts';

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
const desktopApp = { bundleId: 'com.apple.finder', name: 'Finder' };

const harness = createWorkerDispatchHarness({ memories: sampleMemories(1086) });
try {
  const website = await harness.start(
    addWorkerTodo(harness, {
      id: '11111111-1111-4111-8111-111111111111',
      title: 'Garden club website',
      instruction: websiteTask,
    })
  );
  const codingTodo = addWorkerTodo(harness, {
    id: '22222222-2222-4222-8222-222222222222',
    title: 'Fix the session loader',
    instruction: codingTask,
    adapter: 'codex-desktop',
    check: { pack: 'coding', kind: 'pr_merged', params: { urls: [WORKER_FIXTURE_PR] } },
  });
  const codingStart = await harness.runner.start(codingTodo.id);
  const coding =
    'todo' in codingStart && codingStart.todo.state === 'doing' ? harness.deliveries.at(-1)! : null;
  const desktopTodo = addWorkerTodo(harness, {
    id: '44444444-4444-4444-8444-444444444444',
    title: 'Sort the Downloads folder',
    instruction: 'Move the downloaded release notes PDF into the project documents folder.',
    adapter: 'hyperneo',
    desktopApps: [desktopApp],
  });
  const desktopTemplate = await harness.start(desktopTodo);
  const desktopClaude = await harness.start(
    addWorkerTodo(harness, {
      id: '55555555-5555-4555-8555-555555555555',
      title: 'Organize release notes on Claude',
      instruction: 'Move the downloaded release notes PDF into the project documents folder.',
      adapter: 'claude-code',
      desktopApps: [desktopApp],
    })
  );
  const desktopCodex = await harness.start(
    addWorkerTodo(harness, {
      id: '66666666-6666-4666-8666-666666666666',
      title: 'Organize release notes on Codex',
      instruction: 'Move the downloaded release notes PDF into the project documents folder.',
      adapter: 'codex-desktop',
      desktopApps: [desktopApp],
    })
  );
  const stages = await measureStageAssignments(harness);
  const plan = measurePlanCheckSample();
  const wake = await measureWakeSample();
  const beforeContinue = harness.calls.length;
  const continued = await harness.runner.proceed(desktopTodo.id, continuation);
  if (!('sent' in continued)) throw new Error(`Continue failed: ${JSON.stringify(continued)}`);
  const sendCall = harness.calls.slice(beforeContinue).find((call) => call.name === 'work.send');
  const question = await measureQuestionFallback(harness, desktopTodo);
  const waiting = measureWaitingReply(harness);

  const samples: {
    name: string;
    message: string;
    facts?: { task?: string; contract?: string; plan?: string };
  }[] = [
    { name: 'website (Claude)', message: website, facts: { task: websiteTask } },
    ...(coding
      ? [
          {
            name: 'coding (Codex, incl. driver + attribution A)',
            message: coding,
            facts: { task: codingTask },
          },
        ]
      : []),
    {
      name: 'desktop template (local HyperNeo)',
      message: desktopTemplate,
      facts: {
        task: 'Finish when The requested result is verified\n\nMove the downloaded release notes PDF into the project documents folder.',
      },
    },
    {
      name: 'desktop app (Claude)',
      message: desktopClaude,
      facts: { task: 'Move the downloaded release notes PDF into the project documents folder.' },
    },
    {
      name: 'desktop app (Codex)',
      message: desktopCodex,
      facts: { task: 'Move the downloaded release notes PDF into the project documents folder.' },
    },
    ...stages.map((stage) => ({
      name: `${stage.stage} (neo.coding.assign)`,
      message: stage.message,
      facts: { contract: stage.contract },
    })),
    { name: 'plan check', message: plan.message, facts: { plan: plan.plan } },
    { name: 'continue', message: String(sendCall!.input.message), facts: { task: continuation } },
    { name: 'scheduled wake', message: wake },
  ];
  for (const sample of samples) {
    const result = measureWorkerMessage(sample.message, sample.facts ?? {});
    console.log(`\n## ${sample.name}`);
    console.log(
      `Total: ${result.totalUtf8} UTF-8 bytes | ${result.utf16} UTF-16 units / WORK_MESSAGE_MAX=${result.limit}`
    );
    for (const section of result.sections) console.log(`  ${section.name}: ${section.utf8} B`);
  }
  if (!coding) {
    console.log('\n## coding (Codex)');
    console.log('Not delivered:', JSON.stringify(codingStart));
  }
  console.log('\n## question report after failed report call');
  console.log(JSON.stringify(question));
  console.log('\n## multi-PR waiting reply');
  console.log(JSON.stringify(waiting));
} finally {
  harness.cleanup();
}

export type { WorkerDispatchHarness };
