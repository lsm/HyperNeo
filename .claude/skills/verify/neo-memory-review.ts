import assert from 'node:assert/strict';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { Client } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StreamableHTTPClientTransport } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoConversationAskRepository } from '../../../packages/daemon/src/storage/repositories/neo-conversation-ask-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { SessionScheduleRepository } from '../../../packages/daemon/src/storage/repositories/session-schedule-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import type { NeoPublication } from '../../../packages/shared/src/types/neo-publication.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
const evidence = join(run, 'evidence');
mkdirSync(evidence);
copyFileSync(join(import.meta.dir, 'gh-stub.sh'), join(run, 'bin/gh'));
chmodSync(join(run, 'bin/gh'), 0o755);

const checks: string[] = [];
const briefs: string[] = [];
const completionResults: string[] = [];
const refusals: string[] = [];
const wakes: string[] = [];
let unfinished = false;
const modelRequests: {
  model: string;
  nightly: boolean;
  tools: string[];
  thinking?: { type?: string };
  effort?: unknown;
}[] = [];
const model = 'claude-haiku-4-5-20251001';
let mode: 'file' | 'hold' | 'skip' = 'file';
let release: (() => void) | undefined;
const mock = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === '/v1/models')
      return Response.json({
        data: [
          { id: model, type: 'model', display_name: 'Haiku', created_at: '2025-10-01T00:00:00Z' },
        ],
        has_more: false,
      });
    if (path.endsWith('/count_tokens')) return Response.json({ input_tokens: 100 });
    if (path !== '/v1/messages') return new Response(null, { status: 200 });
    const body = (await req.json()) as {
      stream: boolean;
      model: string;
      messages: { role: string; content: unknown }[];
      tools?: { name: string }[];
      thinking?: { type?: string };
      output_config?: { effort?: unknown };
    };
    const text = (content: unknown) =>
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.map((block) => block.text ?? '').join('\n')
          : '';
    const brief = body.messages
      .map((message) => text(message.content))
      .map(
        (content) => /Nightly review window:[\s\S]*?Leave empty categories out\./.exec(content)?.[0]
      )
      .find(Boolean);
    const wake = body.messages
      .map((message) => text(message.content))
      .find((content) => content.includes('left unfinished items'));
    if (!brief && body.tools?.length && wake && !wakes.includes(wake)) wakes.push(wake);
    modelRequests.push({
      model: body.model,
      nightly: !!brief,
      tools: body.tools?.map((tool) => tool.name) ?? [],
      thinking: body.thinking,
      effort: body.output_config?.effort,
    });
    const transcript = JSON.stringify(body.messages);
    const name = body.tools?.find((tool) =>
      tool.name.endsWith('hyperneo-operations__invoke')
    )?.name;
    const tool = (name: string, input: unknown) => ({
      type: 'tool_use',
      id: `toolu_${crypto.randomUUID()}`,
      name,
      input,
    });
    let block: ReturnType<typeof tool> | { type: 'text'; text: string } = {
      type: 'text',
      text: 'Turn settled.',
    };
    if (brief && body.tools?.length) {
      if (!body.messages.some((message) => message.role === 'assistant')) briefs.push(brief);
      if (mode === 'hold')
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      const filings = body.messages.filter(
        (message) =>
          message.role === 'assistant' &&
          JSON.stringify(message.content).includes('memory.review.done')
      ).length;
      const populated = brief.includes('Finished fixture');
      const finished = filings > (populated ? 1 : 0);
      if (mode === 'file' && !finished) {
        if (!name)
          block = tool('ToolSearch', {
            query: 'select:mcp__hyperneo-operations__invoke',
            max_results: 1,
          });
        else if (
          !body.messages.some(
            (message) =>
              message.role === 'assistant' &&
              JSON.stringify(message.content).includes('neo.publication.publish')
          )
        )
          block = tool(name, {
            name: 'neo.publication.publish',
            input: { requestId: 'extra', text: 'Unexpected extra post' },
          });
        else {
          assert.match(transcript, /avatar_required/);
          if (filings) {
            refusals.push(JSON.stringify(body.messages.at(-1)?.content));
            assert.match(refusals.at(-1)!, /report_too_long/);
            assert.match(refusals.at(-1)!, /move the rest to details/);
          }
          block = tool(name, {
            name: 'memory.review.done',
            input: {
              summaries: populated
                ? { done: filings ? 'Finished fixture' : 'Finished fixture '.repeat(30) }
                : unfinished
                  ? { moved: 'Synthetic moved item', stillStuck: 'Synthetic stuck item' }
                  : {},
              details: 'Synthetic full report.',
            },
          });
        }
      } else if (finished) {
        completionResults.push(JSON.stringify(body.messages.at(-1)?.content));
      }
    }
    const usage = { input_tokens: 100, output_tokens: 10 };
    const message = {
      id: `msg_${crypto.randomUUID()}`,
      type: 'message',
      role: 'assistant',
      model: body.model,
      content: [block],
      stop_reason: block.type === 'tool_use' ? 'tool_use' : 'end_turn',
      stop_sequence: null,
      usage,
    };
    if (!body.stream) return Response.json(message);
    const events = [
      [
        'message_start',
        { type: 'message_start', message: { ...message, content: [], stop_reason: null } },
      ],
      [
        'content_block_start',
        {
          type: 'content_block_start',
          index: 0,
          content_block: 'input' in block ? { ...block, input: {} } : { type: 'text', text: '' },
        },
      ],
      [
        'content_block_delta',
        {
          type: 'content_block_delta',
          index: 0,
          delta:
            'input' in block
              ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
              : { type: 'text_delta', text: block.text },
        },
      ],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      [
        'message_delta',
        {
          type: 'message_delta',
          delta: { stop_reason: message.stop_reason, stop_sequence: null },
          usage,
        },
      ],
      ['message_stop', { type: 'message_stop' }],
    ];
    return new Response(
      events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''),
      { headers: { 'content-type': 'text/event-stream' } }
    );
  },
});
process.env.HYPERNEO_USE_DEV_PROXY = '1';
process.env.VERIFY_MOCK_PORT = String(mock.port);
const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const { refreshModels, getAvailableModels } = await import(
  '../../../packages/daemon/src/lib/model-service.ts'
);
const clock = Date.now;
const first = Date.parse('2031-12-03T08:00:00Z');
const quarter = 15 * 60_000;
const day = 24 * 60 * 60_000;
let now = first - 2 * quarter;
Date.now = () => now;
const conversation = crypto.randomUUID();
const root = `neo:${conversation}`;
const options = {
  config: {
    ...getConfig({
      port: 0,
      host: '127.0.0.1',
      dbPath: join(run, 'data/daemon.db'),
      workspaceRoot: run,
    }),
    disableWorktrees: true,
  },
  verbose: false,
};
const boot = async () => {
  const app = await createDaemonApp(options);
  await app.spaceRuntimeService?.ready();
  assert(app.server.port > 0 && app.server.port !== 8399);
  const hub = new MessageHub({ defaultSessionId: 'global' });
  const transport = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${app.server.port}/ws`,
    autoReconnect: false,
    createSocket: (url) =>
      new WebSocket(url, { headers: { authorization: `Bearer ${readLocalCredential()}` } }),
  });
  hub.registerTransport(transport);
  await transport.initialize();
  const db = app.db.getDatabase();
  const schedules = new SessionScheduleRepository(db);
  return {
    app,
    hub,
    db,
    schedule: () => schedules.getBySource('memory_review', root),
    close: async () => {
      await transport.close();
      hub.cleanup();
      await app.cleanup();
    },
  };
};

let daemon = await boot();
const waitFor = async (label: string, condition: () => unknown) => {
  const deadline = clock() + 20_000;
  while (clock() < deadline) {
    const value = condition();
    if (value) return value;
    daemon.db
      .prepare(`UPDATE job_queue SET run_at = 0 WHERE status = 'pending'
      AND ((queue = 'mailbox' AND json_extract(payload, '$.to.sessionId') LIKE 'neo:nightly:%')
        OR (queue = 'mailbox' AND json_extract(payload, '$.to.sessionId') = ?)
        OR (queue = 'message_delivery' AND (json_extract(payload, '$.sessionId') LIKE 'neo:nightly:%'
          OR json_extract(payload, '$.sessionId') = ?)))`)
      .run(root, root);
    await daemon.app.jobProcessor.tick();
    await Bun.sleep(50);
  }
  assert.fail(label);
};
const tick = async (at: number, expected = 'fired') => {
  now = at;
  const pending = daemon.schedule()?.pendingJobId;
  assert(pending);
  daemon.db
    .prepare("UPDATE job_queue SET run_at = 0 WHERE id = ? AND status = 'pending'")
    .run(pending);
  await daemon.app.jobProcessor.tick();
  await waitFor('Scheduler did not settle', () => daemon.schedule()?.pendingJobId !== pending);
  assert.equal(daemon.schedule()?.lastOutcome, expected);
};
const reader = async () => {
  const page = await daemon.hub.request<{ ok: boolean; items: NeoPublication[] }>(
    'operation.invoke',
    {
      name: 'neo.publication.read',
      input: { conversationId: conversation, after: 0, limit: 100 },
    }
  );
  assert(page.ok);
  return page.items;
};
const file = (date: string) =>
  join(run, 'data', 'Neo', 'morning-reviews', conversation, `${date}.md`);
const settled = async (date: string) => {
  await waitFor(
    `Report ${date} was not published`,
    () =>
      existsSync(file(date)) &&
      daemon.db
        .prepare('SELECT 1 FROM neo_publications WHERE conversation_id = ? AND payload_json LIKE ?')
        .get(conversation, `%${date}%`)
  );
  const reports = await reader();
  const published = reports.filter((item) => item.shortText?.includes(date));
  assert.equal(published.length, 1);
  const report = published[0].shortText;
  assert.match(report!, /anthropic \/ .*(model as Neo|model from Neo|同一个模型|saved route)/);
  assert.doesNotMatch(report!, /Synthetic full report/);
  assert.match(published[0].fullText, /Synthetic full report/);
  const requested = modelRequests.findLast((request) => request.nightly && request.tools.length);
  const chosen = /anthropic \/ ([^ ,（]+)(?:,| \(|（)/.exec(report ?? '')?.[1];
  assert(
    chosen &&
      requested &&
      (requested.model === chosen ||
        ['sonnet', 'opus', 'haiku'].some(
          (alias) => alias === chosen && requested.model.includes(alias)
        )),
    `Reported model ${chosen} did not match SDK request ${requested?.model}`
  );
  assert.match(readFileSync(file(date), 'utf8'), /Synthetic full report/);
  copyFileSync(file(date), join(evidence, `${date}.md`));
  writeFileSync(join(evidence, `${date}-message.json`), JSON.stringify(published[0], null, 2));
  return report!;
};

try {
  await daemon.hub.request('providers.create', {
    params: {
      providerId: 'anthropic',
      displayName: 'Loopback',
      kind: 'built_in',
      authType: 'api_key',
      isEnabled: true,
      isDefault: true,
      sortOrder: 0,
    },
    credentials: { apiKey: 'sk-devproxy-test-key' },
  });
  await refreshModels();
  assert(
    getAvailableModels().some(
      (candidate) => candidate.provider === 'anthropic' && candidate.available
    ),
    'Loopback model missing from the catalog'
  );
  await daemon.app.sessionManager.createSession({
    sessionId: root,
    title: 'Synthetic Neo',
    config: { provider: 'anthropic', model, queryMode: 'manual', settingSources: [] },
  });
  assert(
    new NeoRepository(daemon.db).reserveBinding({ sessionId: root, kind: 'neo', projectId: null })
  );
  const askId = crypto.randomUUID();
  assert(
    new NeoConversationAskRepository(daemon.db).append({
      conversationId: conversation,
      requestId: askId,
      askOrigin: { sessionId: root, messageId: askId },
      content: 'Synthetic human request',
    }).accepted
  );
  daemon.db
    .prepare('UPDATE neo_conversation_asks SET created_at = ? WHERE conversation_id = ?')
    .run(new Date(now).toISOString(), conversation);
  daemon.db
    .prepare(
      "INSERT INTO neo_matters (id, session_id, title, request, status, created_at, updated_at) VALUES ('fixture', ?, 'Synthetic work', '', 'open', ?, ?)"
    )
    .run(root, now, now);
  daemon.db
    .prepare(
      "INSERT INTO neo_todos (id, matter_id, position, title, state, done_when, instruction, created_at, updated_at, finished_at) VALUES ('fixture', 'fixture', 0, 'Finished fixture', 'done', '', '', ?, ?, ?)"
    )
    .run(now, now, now);
  await daemon.app.internalEventBus.publish('neo.changed', {});
  await tick(first - quarter, 'skipped_not_due');
  await tick(first);
  assert.match(await settled('2031-12-03'), /^- Done: Finished fixture$/m);
  assert(briefs.some((brief) => brief.includes('Synthetic human request')));
  assert.equal(
    daemon.db
      .prepare(
        "SELECT count(*) AS count FROM operation_refusals WHERE operation = 'neo.publication.publish' AND session_id LIKE 'neo:nightly:%'"
      )
      .get()?.count,
    1
  );
  assert.equal((await reader()).length, 1);
  assert.equal(refusals.length, 1);
  checks.push('Normal day, an over-long report refused then shortened, extra publishing denied');

  assert(briefs.at(-1)?.includes('in English'));
  await daemon.hub.request('settings.global.update', { updates: { language: 'zh-Hans' } });
  await tick(first + day);
  const quiet = await settled('2031-12-04');
  assert.match(quiet, /^早间回顾 · 2031-12-04$/m);
  assert.equal(quiet.match(/^- /gm)?.length, 1);
  assert.doesNotMatch(quiet, /Morning review|Model:|Done/);
  assert(briefs.at(-1)?.includes('in Simplified Chinese'));
  await daemon.hub.request('settings.global.update', { updates: { language: 'en' } });
  assert(!briefs.at(-1)?.includes('Finished fixture'));
  checks.push('Empty day in Chinese folds the empty categories into one line');

  mkdirSync(file('2031-12-05'));
  const failedCount = briefs.length;
  await tick(first + 2 * day);
  await waitFor('Failed review did not get a native turn', () => briefs.length > failedCount);
  const failedBrief = briefs.at(-1);
  const activeChild = () =>
    daemon.app.sessionManager
      .listSessions()
      .find((session) => session.id.startsWith('neo:nightly:') && session.status === 'active');
  await waitFor('Failed review did not retire', () => !activeChild());
  assert.equal((await reader()).length, 2);
  assert.match(completionResults.at(-1) ?? '', /EISDIR|internal|failed/i);
  rmdirSync(file('2031-12-05'));
  await tick(first + 2 * day + quarter);
  await settled('2031-12-05');
  assert.equal(briefs.at(-1), failedBrief);
  await tick(first + 2 * day + 2 * quarter, 'skipped_not_due');
  assert.equal((await reader()).length, 3);
  checks.push('Failed filing rolled back and retried the same brief to publish once');

  await waitFor('Retried review did not retire', () => !activeChild());
  mode = 'hold';
  await tick(first + 3 * day);
  await waitFor('Restart fixture did not enter the native model turn', () => release);
  const interrupted = daemon.app.sessionManager
    .listSessions()
    .find((session) => session.id.startsWith('neo:nightly:') && session.status === 'active');
  assert(interrupted);
  const grant = await daemon.app.sessionManager.grantOperationMcp(root);
  const rootMcp = new Client({ name: 'nightly-review-proof', version: '1' });
  try {
    await rootMcp.connect(
      new StreamableHTTPClientTransport(new URL(grant.endpoint), {
        requestInit: { headers: { Authorization: `Bearer ${grant.bearer}` } },
      })
    );
    const reply = await rootMcp.callTool({
      name: 'invoke',
      arguments: {
        name: 'memory.review.done',
        input: { summaries: {}, details: 'Root cannot file.' },
      },
    });
    assert(Array.isArray(reply.content) && reply.content[0]?.type === 'text');
    const refusal = JSON.parse(reply.content[0].text);
    assert.equal(refusal.accepted, false);
    assert.match(refusal.reason, /^no_pending_review\b/);
    assert.equal((await reader()).length, 3);
  } finally {
    await rootMcp.close();
  }
  const restartBrief = briefs.at(-1);
  const closing = daemon.close();
  release?.();
  await closing;
  daemon = await boot();
  assert(['ended', 'archived'].includes(daemon.app.db.getSession(interrupted.id)?.status ?? ''));
  await refreshModels();
  mode = 'file';
  await tick(first + 3 * day + quarter);
  await settled('2031-12-06');
  assert.equal(briefs.at(-1), restartBrief);
  assert.equal((await reader()).length, 4);
  checks.push(
    'Daemon restart retired the interrupted child, retried the same brief and published once'
  );
  mode = 'skip';
  const cappedDay = first + 4 * day;
  const beforeCap = briefs.length;
  const missedActivityAt = cappedDay - 1;
  daemon.db
    .prepare(`INSERT INTO neo_todos
    (id, matter_id, position, title, state, done_when, instruction, created_at, updated_at, finished_at)
    VALUES ('missed-fixture', 'fixture', 1, 'Missed-window completion', 'done', '', '', ?, ?, ?)`)
    .run(missedActivityAt, missedActivityAt, missedActivityAt);
  for (const [index, at] of [cappedDay, cappedDay + quarter].entries()) {
    await tick(at);
    await waitFor(
      'Unfiled review did not get a native turn',
      () => briefs.length > beforeCap + index
    );
    await waitFor('Unfiled review did not retire', () => !activeChild());
  }
  await tick(cappedDay + 2 * quarter, 'skipped_not_due');
  await tick(cappedDay + 3 * quarter, 'skipped_not_due');
  assert.equal(briefs.length, beforeCap + 2);
  assert.equal((await reader()).length, 4);
  mode = 'file';
  await tick(cappedDay + day);
  await settled('2031-12-08');
  assert.match(briefs.at(-1) ?? '', /Unreviewed earlier activity[\s\S]*Missed-window completion/);
  assert.match(briefs.at(-1) ?? '', /Earlier work that still cannot move[^\n]*summary categories/);
  assert.match(
    readFileSync(file('2031-12-08'), 'utf8'),
    /Covers 2031-12-07 03:00 to 2031-12-08 03:00 Eastern/
  );
  assert.equal((await reader()).length, 5);
  checks.push(
    'Two unfiled turns stop retries, and their evidence reaches the next date separately'
  );
  const failedLaunchDay = cappedDay + 2 * day;
  daemon.db.exec(`CREATE TRIGGER proof_nightly_launch_failure BEFORE INSERT ON sessions
    WHEN NEW.id LIKE 'neo:nightly:%'
    BEGIN SELECT RAISE(ABORT, 'proof: nightly child creation failed'); END`);
  try {
    await tick(failedLaunchDay, 'skipped_delivery_unconfirmed');
    assert.equal((await reader()).length, 5);
  } finally {
    daemon.db.exec('DROP TRIGGER proof_nightly_launch_failure');
  }
  await tick(failedLaunchDay + quarter);
  await settled('2031-12-09');
  assert.doesNotMatch(briefs.at(-1) ?? '', /Missed-window completion/);
  assert.equal((await reader()).length, 6);
  checks.push('A child creation failure leaves the cadence armed and the retry files once');
  const saved = await daemon.hub.request<{ ok: boolean }>('operation.invoke', {
    name: 'pack.preferences.set',
    input: {
      pack: 'model-routing',
      scope: { kind: 'global', key: '' },
      key: 'routes',
      value: [
        {
          kind: 'nightly-review',
          lines: [
            { provider: 'anthropic', model: 'haiku', effort: 'max' },
            { provider: 'anthropic', model: 'opus', effort: 'medium' },
          ],
        },
      ],
    },
  });
  assert(saved.ok, JSON.stringify(saved));
  const routedTurn = () =>
    modelRequests.findLast((request) => request.nightly && request.tools.length);
  mode = 'skip';
  const beforeRoute = briefs.length;
  await tick(failedLaunchDay + day);
  await waitFor('Routed review did not get a native turn', () => briefs.length > beforeRoute);
  await waitFor('Routed review did not retire', () => !activeChild());
  assert.deepEqual(
    { model: routedTurn()?.model, thinking: routedTurn()?.thinking?.type, effort: routedTurn()?.effort },
    { model: 'claude-haiku-5-5', thinking: 'adaptive', effort: 'max' }
  );
  const queuedWakes = () =>
    daemon.db
      .prepare(
        "SELECT count(*) AS count FROM job_queue WHERE queue = 'mailbox' AND payload LIKE '%left unfinished items%'"
      )
      .get()?.count;
  assert.equal(queuedWakes(), 0);
  checks.push('Six reports with nothing unfinished never wake the main Neo');
  mode = 'file';
  unfinished = true;
  await tick(failedLaunchDay + day + quarter);
  assert.match(
    await settled('2031-12-10'),
    /^Model: anthropic \/ opus, thinking medium \(your saved route for the nightly review\)$/m
  );
  assert.deepEqual(
    { model: routedTurn()?.model, effort: routedTurn()?.effort },
    { model: 'claude-opus-5-5', effort: 'medium' }
  );
  checks.push(
    'A saved route runs its first entry at Max, and the retry after it fails uses the next entry'
  );
  await waitFor(
    'Last review was not archived',
    () =>
      !daemon.db
        .prepare("SELECT 1 FROM sessions WHERE id LIKE 'neo:nightly:%' AND status <> 'archived'")
        .get()
  );
  await waitFor('The main Neo was not woken with the unfinished item', () => wakes.length);
  assert.equal(wakes.length, 1);
  assert.match(wakes[0], /^- Still stuck: Synthetic stuck item$/m);
  assert(wakes[0].includes(file('2031-12-10')));
  assert.doesNotMatch(wakes[0], /Synthetic moved item/);
  assert.equal(queuedWakes(), 1);
  checks.push('An unfinished item wakes the main Neo once with the item and the report path');
  console.log(
    `PASS ${checks.length} scheduler scenarios, seven daily reports and seven full Markdown files.`
  );
} finally {
  release?.();
  Date.now = clock;
  const jobs = daemon.db
    .prepare(
      "SELECT queue, status, error, run_at FROM job_queue WHERE queue IN ('mailbox','sessionSchedule.fire', 'message_delivery') ORDER BY created_at"
    )
    .all();
  const sessions = daemon.app.sessionManager
    .listSessions()
    .map(({ title, status, processingState, lastError }) => ({
      title,
      status,
      processingState,
      lastError,
    }));
  await daemon.close();
  await mock.stop(true);
  writeFileSync(
    join(evidence, 'scheduler-review.json'),
    JSON.stringify({ checks, briefs, wakes, modelRequests, refusals, completionResults, sessions, jobs }, null, 2)
  );
}
