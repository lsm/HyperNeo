import { WorkDeliveryInputRepository } from '../../../../src/storage/repositories/work-delivery-input-repository';
import { configureWorkerSandbox } from '../../../../src/lib/drivers/worker-sandbox';
import { CODING_REVIEW_BRIEF, QA_SYSTEM_CONTRACT } from '@hyperneo/prompts';
import { afterEach, describe, test, expect } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { hostname, tmpdir } from 'node:os';
import { z } from 'zod';
import { codingSessionAssignmentReads } from '../../../../src/lib/neo/packs/coding/session-assignments-worker.ts';
import {
  bindGateway,
  DbGateway,
  gatewayFor,
} from '../../../../src/storage/db-gateway/db-gateway.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { recordTodoRole } from '../../../../src/storage/repositories/work-started-sessions-worker.ts';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import { CodingPrLedgerRepository } from '../../../../src/lib/neo/packs/coding/pr-ledger.ts';
import { CodingAssignmentsRepository } from '../../../../src/lib/neo/packs/coding/assignments.ts';
import { createCodingAssignmentOperation } from '../../../../src/lib/neo/packs/coding/assign-operation.ts';
import type { CodingLines } from '../../../../src/lib/neo/packs/coding/stage-lines.ts';
import type { NeoLine, NeoLineScope } from '../../../../src/lib/neo/pack-contract.ts';
import { runCodingReview } from '../../../../src/lib/neo/packs/coding/review.ts';
import { createCodingResultOperation } from '../../../../src/lib/neo/packs/coding/result-operation.ts';
import { StartWorkInputSchema } from '../../../../src/lib/drivers/work-operations.ts';
import { neoStartPlace } from '../../../../src/lib/neo/start-place.ts';
import { createCodingStartPlacePolicy } from '../../../../src/lib/neo/packs/coding/start-place.ts';
import { createOperationRegistry } from '../../../../src/lib/operations/registry.ts';
import { invokeOperation, type OperationOutcome } from '../../../../src/lib/operations/invoke.ts';

const initialPath = process.env.PATH;
const initialDataDir = process.env.HYPERNEO_DATA_DIR;
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  process.env.PATH = initialPath;
  if (initialDataDir === undefined) delete process.env.HYPERNEO_DATA_DIR;
  else process.env.HYPERNEO_DATA_DIR = initialDataDir;
  configureWorkerSandbox(() => 'off');
});
const url = 'https://github.com/synthetic/actors/pull/7';
const head = 'a'.repeat(40),
  next = 'b'.repeat(40);
const write = { adapter: 'codex-desktop', id: 'author' };
const place = { machine: 'fixture', name: 'Fixture' };
const author = { adapter: write.adapter, place, model: 'gpt-6', effort: 'high' };
const reviewer = { adapter: 'claude-code', place, model: 'claude-opus-5-5', effort: 'high' };
type Start = z.infer<typeof StartWorkInputSchema>;
function fixture(
  simulate?: (input: Start, count: number) => Promise<OperationOutcome> | OperationOutcome,
  lines?: CodingLines,
  stop?: () => OperationOutcome
) {
  const root = mkdtempSync(join(tmpdir(), 'neo-actor-'));
  process.env.HYPERNEO_DATA_DIR = join(root, 'data');
  const view = join(root, 'data', 'worktrees', 'synthetic', 'actors', 'neo-read');
  execFileSync('git', ['init', '-q', view]);
  execFileSync('git', ['-C', view, 'read-tree', '--empty']);
  const project = join(root, 'project');
  execFileSync('git', ['init', '-q', project]);
  execFileSync('git', [
    '-C',
    project,
    'remote',
    'add',
    'origin',
    'https://github.com/synthetic/actors.git',
  ]);
  const pr = {
    body: 'Agent: gpt-6-sol (effort: high) via codex-desktop',
    headRefOid: head,
    state: 'OPEN',
  };
  const publish = () => writeFileSync(join(root, 'pr.json'), JSON.stringify(pr));
  publish();
  writeFileSync(
    join(root, 'gh'),
    `#!${process.execPath}\nimport{readFileSync}from'node:fs';if(process.argv[2]!=='pr'||process.argv[3]!=='view')process.exit(1);process.stdout.write(readFileSync(${JSON.stringify(join(root, 'pr.json'))},'utf8'));`,
    { mode: 0o700 }
  );
  process.env.PATH = `${root}:${initialPath}`;
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  createCodingPackTables(db);
  cleanups.push(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  db.exec(
    "INSERT INTO neo_concerns (id,title,summary,context,revision,created_at,updated_at) VALUES ('project','Actors','','',1,1,1)"
  );
  const projectAlias = db.prepare(
    'INSERT INTO neo_project_workspaces (alias, project_id) VALUES (?, ?)'
  );
  projectAlias.run('repository:github.com/synthetic/actors', 'project');
  projectAlias.run(`folder:${hostname()}\u0000${project}`, 'project');
  db.exec(
    "INSERT INTO neo_matters (id,session_id,title,request,created_at,updated_at) VALUES ('ask','neo-fixture','Actors','Actors',1,1); INSERT INTO neo_todos (id,matter_id,position,title,done_when,state,created_at,updated_at) VALUES ('todo','ask',1,'Actors','Merged','doing',1,1)"
  );
  db.exec(
    "INSERT INTO pack_coding_todos (todo_id, repo) VALUES ('todo', 'github.com/synthetic/actors')"
  );
  const ledger = new CodingPrLedgerRepository(db),
    assignments = new CodingAssignmentsRepository(db),
    sessions = new NeoTodoSessionRepository(db);
  sessions.bind('todo', write, 1);
  db.prepare('UPDATE neo_todos SET check_json = ? WHERE id = ?').run(
    JSON.stringify({ pack: 'coding', kind: 'pr_merged', params: { urls: [url] } }),
    'todo'
  );
  ledger.stageFacts.observeHead(url, head, 1);
  const starts: Start[] = [],
    stops: unknown[] = [];
  const success = (input: Start, count: number): OperationOutcome => ({
    kind: 'completed',
    value: {
      ok: true,
      value: {
        ref: { adapter: input.adapter, id: `fresh-${count}` },
        title: input.title,
        place: input.place,
        status: 'running',
        lastActivityAt: 1,
        model: input.model ?? reviewer.model,
        effort: input.effort,
      },
    },
  });
  const admitPlace = neoStartPlace({
    db,
    machine: hostname(),
    policy: createCodingStartPlacePolicy(db),
  });
  const registry = createOperationRegistry([
    createCodingAssignmentOperation({
      db,
      ledger,
      review: runCodingReview,
      ...(lines ? { lines } : {}),
      invoke: async (name, input) => {
        if (name === 'work.stop') {
          stops.push(input);
          if (stop) return stop();
          return { kind: 'completed', value: { ok: true, value: { stopped: true } } };
        }
        expect(name).toBe('work.start');
        const request = StartWorkInputSchema.parse(input);
        const admitted = await admitPlace(request, { source: 'internal', role: 'neo' });
        if (!('value' in admitted)) return { kind: 'completed', value: admitted.reason };
        starts.push(request);
        return simulate ? simulate(request, starts.length) : success(request, starts.length);
      },
    }),
  ]);
  const invokeAssignment = (patch: Record<string, unknown> = {}) =>
    invokeOperation(
      registry,
      'neo.coding.assign',
      {
        todoId: 'todo',
        url,
        head,
        acceptanceContract: 'artifact:contract',
        stage: 'review',
        candidates: [author, reviewer],
        ...patch,
      },
      { source: 'internal', role: 'neo' }
    );
  const assign = async (patch: Record<string, unknown> = {}) => {
    const outcome = await invokeAssignment(patch);
    expect(outcome.kind).toBe('completed');
    if (outcome.kind !== 'completed') throw new Error(outcome.message);
    return outcome.value as {
      ok: boolean;
      reason?: string;
      assignment?: ReturnType<typeof assignments.read>['review'];
    };
  };
  const set = (key: string, value: unknown) =>
    db
      .prepare(`INSERT INTO neo_pack_preferences
    (pack,scope_kind,scope_key,key,value_json,set_by,set_at) VALUES ('coding','repo','synthetic/actors',?,?,'human',1)
    ON CONFLICT DO UPDATE SET value_json=excluded.value_json`)
      .run(key, JSON.stringify(value));
  return {
    db,
    ledger,
    assignments,
    sessions,
    invokeAssignment,
    assign,
    starts,
    stops,
    pr,
    publish,
    set,
    success,
    view,
    project,
  };
}

describe('coding actor assignments', () => {
  test('a changed head between eligibility snapshots prevents dispatch', async () => {
    const f = fixture();
    const gateway = new DbGateway(':memory:', f.db);
    const run = gateway.run.bind(gateway);
    let checks = 0;
    gateway.run = (op, args) => {
      if (
        op.name === 'coding.sessionAssignmentReads' &&
        (args as { method: string }).method === 'eligibility' &&
        ++checks === 2
      )
        f.ledger.stageFacts.observeHead(url, 'b'.repeat(40), 2);
      return run(op, args);
    };
    bindGateway(f.db, gateway);
    try {
      expect(await f.assign()).toMatchObject({
        ok: false,
        reason: expect.stringContaining('current PR head'),
      });
      expect(checks).toBe(2);
      expect(f.starts).toHaveLength(0);
      expect(f.assignments.read('todo', url, head)).toEqual({});
    } finally {
      await gateway.close();
    }
  });

  test('review ranks only its eligible hyperneo candidates as coding.review and starts the first ranked one', async () => {
    const sonnet = { adapter: 'hyperneo', place, model: 'claude-sonnet-5-5', effort: 'high' };
    const opus = { adapter: 'hyperneo', place, model: 'claude-opus-5-5', effort: 'high' };
    const calls: { kind: string; candidates: readonly NeoLine[]; scope: NeoLineScope }[] = [];
    const rank: CodingLines['rank'] = async (kind, candidates, scope) => {
      calls.push({ kind, candidates, scope });
      return {
        ranked: [...candidates].reverse().map((line) => ({ line })),
        skipped: [],
        exhausted: false,
      };
    };
    const lines: CodingLines = {
      models: () => [],
      active: () => true,
      resolve: async (target) => ({ ok: true, value: { model: target.model } }),
      rank,
    };
    const f = fixture(undefined, lines);
    f.db.exec(
      "INSERT INTO neo_concerns (id,title,summary,context,revision,created_at,updated_at) VALUES ('p1','P1','','',1,0,0)"
    );
    f.db.prepare("UPDATE neo_matters SET project_id = 'p1' WHERE id = 'ask'").run();
    expect(await f.assign({ candidates: [author, sonnet, opus] })).toMatchObject({ ok: true });
    expect(calls.map(({ kind, scope }) => ({ kind, scope }))).toEqual([
      { kind: 'coding.review', scope: { repo: 'synthetic/actors', projectId: 'p1' } },
    ]);
    expect(calls[0].candidates.map((line) => line.model)).toEqual([
      'claude-sonnet-5-5',
      'claude-opus-5-5',
    ]);
    expect(f.starts.map((start) => start.model)).toEqual(['claude-opus-5-5']);
    const external = fixture(undefined, lines);
    expect(await external.assign()).toMatchObject({ ok: true });
    expect(calls).toHaveLength(1);
  });
  test('when a route reorders the candidates, the fallback notes are the started candidate own', async () => {
    const sonnet = { adapter: 'hyperneo', place, model: 'claude-sonnet-5-5', effort: 'high' };
    const opus = { adapter: 'hyperneo', place, model: 'claude-opus-5-5', effort: 'low' };
    const lines: CodingLines = {
      models: () => [],
      active: () => true,
      resolve: async (target) => ({ ok: true, value: { model: target.model } }),
      rank: async (_kind, candidates) => ({
        ranked: [...candidates].reverse().map((line) => ({ line })),
        skipped: [],
        exhausted: false,
      }),
    };
    const f = fixture(undefined, lines);
    f.set('review.effort', 'high');
    expect(await f.assign({ candidates: [author, opus, sonnet] })).toMatchObject({
      ok: true,
      assignment: {
        actor: { model: 'claude-opus-5-5' },
        fallback: ['Preferred effort "high" is unavailable for this selection; using "low".'],
      },
    });
  });

  test('a review whose every candidate is refused names the skip reasons and starts nothing', async () => {
    const f = fixture(undefined, {
      models: () => [],
      active: () => true,
      resolve: async (target) => ({ ok: true, value: { model: target.model } }),
      rank: async (_kind, candidates) => ({
        ranked: [],
        skipped: candidates.map((line) => ({ line, reason: 'held until later' })),
        exhausted: true,
      }),
    });
    expect(
      await f.assign({
        candidates: [{ adapter: 'hyperneo', place, model: 'claude-sonnet-5-5', effort: 'high' }],
      })
    ).toEqual({
      ok: false,
      reason:
        'No usable model line for coding.review: claude-sonnet-5-5 via hyperneo: held until later.',
    });
    expect(f.starts).toEqual([]);
  });
  test.each([
    'unsupported_model',
    'unsupported_effort',
    'unsupported_preparation',
    'unknown_adapter',
  ] as const)(
    'an unavailable default (%s) is attempted once after a cloned read-only plan reply',
    async (reason) => {
      const f = fixture(() => ({
        kind: 'completed',
        value: { ok: false, reason, detail: 'Synthetic default unavailable' },
      }));
      const gateway = new DbGateway(':memory:', f.db);
      const run = gateway.run.bind(gateway);
      gateway.run = (async (op, args) => {
        f.db.exec('PRAGMA query_only=ON');
        try {
          return structuredClone(await run(op, args));
        } finally {
          f.db.exec('PRAGMA query_only=OFF');
        }
      }) as typeof gateway.run;
      bindGateway(f.db, gateway);
      try {
        expect(await f.assign({ candidates: [reviewer] })).toMatchObject({
          ok: false,
          reason: expect.stringContaining(reason),
        });
        expect(f.starts).toHaveLength(1);
        expect(f.assignments.read('todo', url, head)).toEqual({});
      } finally {
        await gateway.close();
      }
    }
  );
  test.each(['unaccepted', 'uncertain', 'pending', 'returned', 'cancelled'] as const)(
    'records independent review handoff lifecycle after bot assignment: %s',
    async (state) => {
      const f = fixture();
      f.set('reviewBot', 'fixture-bot');
      expect(await f.assign()).toMatchObject({ ok: true, assignment: { bot: 'fixture-bot' } });
      const ref = { adapter: 'hyperneo', id: 'independent-reviewer' };
      const receipt = { executionId: ref.id, inputId: 'accepted-review' };
      if (state !== 'unaccepted') {
        const inputs = new WorkDeliveryInputRepository(f.db);
        const dispatch = await inputs.accept(
          'todo',
          'neo-fixture',
          { verb: 'send', ref },
          'Review',
          2
        );
        await inputs.recordOutcome(
          dispatch,
          {
            ref,
            receipt,
            delivery: {
              delivered: true,
              receipt,
              ...(state === 'uncertain' ? { unconfirmed: true } : {}),
            },
          },
          3
        );
      }
      const pending = { state: 'pending', ref, receipt };
      const result = await f.assign({ candidates: [], handoff: pending });
      if (state === 'unaccepted' || state === 'uncertain') {
        expect(result).toMatchObject({ ok: false });
        return;
      }
      expect(result).toMatchObject({ ok: true, reviewHandoff: { state: 'pending', ref } });
      expect(await f.assign({ candidates: [], handoff: pending })).toMatchObject({ ok: true });
      if (state !== 'pending') {
        expect(await f.assign({ candidates: [], handoff: { state, ref } })).toMatchObject({
          ok: true,
          reviewHandoff: { state, ref },
        });
        expect(await f.assign({ candidates: [], handoff: pending })).toMatchObject({ ok: false });
      }
      expect(f.assignments.read('todo', url, head).review).toMatchObject({ bot: 'fixture-bot' });
      expect(f.starts).toHaveLength(0);
    }
  );

  test.each(['pending', 'returned', 'cancelled'] as const)(
    'a receipt remains bound to its original head after %s',
    async (state) => {
      const f = fixture();
      f.set('reviewBot', 'fixture-bot');
      expect(await f.assign()).toMatchObject({ ok: true });
      const ref = { adapter: 'hyperneo', id: 'independent-reviewer' };
      const inputs = new WorkDeliveryInputRepository(f.db);
      const accept = async (inputId: string) => {
        const receipt = { executionId: ref.id, inputId };
        const dispatch = await inputs.accept(
          'todo',
          'neo-fixture',
          { verb: 'send', ref },
          'Review',
          2
        );
        await inputs.recordOutcome(
          dispatch,
          {
            ref,
            receipt,
            delivery: { delivered: true, receipt },
          },
          3
        );
        return receipt;
      };
      const receipt = await accept('head-a');
      expect(
        await f.assign({ candidates: [], handoff: { state: 'pending', ref, receipt } })
      ).toMatchObject({ ok: true });
      if (state !== 'pending') {
        expect(await f.assign({ candidates: [], handoff: { state, ref } })).toMatchObject({
          ok: true,
        });
      }
      f.pr.headRefOid = next;
      f.publish();
      f.ledger.stageFacts.observeHead(url, next, 4);
      expect(await f.assign({ head: next })).toMatchObject({ ok: true });
      expect(
        await f.assign({ head: next, candidates: [], handoff: { state: 'pending', ref, receipt } })
      ).toMatchObject({ ok: false });
      expect(await f.assignments.reviewHoldsCurrent(url, next)).toEqual([]);
      const fresh = await accept('head-b');
      expect(
        await f.assign({
          head: next,
          candidates: [],
          handoff: { state: 'pending', ref, receipt: fresh },
        })
      ).toMatchObject({ ok: true });
      expect(await f.assignments.reviewHoldsCurrent(url, next)).toMatchObject([
        { assignment: { state: 'pending', receipt: fresh } },
      ]);
    }
  );

  test('configured bot suppresses all reviewer starts, including explicit human/preferences, but permits independent Verify', async () => {
    const f = fixture();
    f.set('reviewBot', 'fixture-bot');
    f.set('review.model', 'unavailable');
    const review = await f.assign({ human: 'human-reviewer', candidates: [] });
    expect(review).toMatchObject({ ok: true, assignment: { bot: 'fixture-bot', write } });
    expect(f.starts).toHaveLength(0);
    const verify = await f.assign({ stage: 'verify', candidates: [author] });
    expect(verify).toMatchObject({
      ok: true,
      assignment: { ref: { adapter: author.adapter, id: 'fresh-1' } },
    });
    expect(f.starts[0].title).toContain('Verify');
    expect(f.starts[0].message).toContain("repository's `.claude/skills/verify/SKILL.md`");
    expect(f.starts[0].preparation).toBeUndefined();
    expect(f.starts[0].message).toContain('## Coding-pack Verify brief');
    expect(f.starts[0].message).not.toContain(QA_SYSTEM_CONTRACT);
    expect(f.starts[0].message).toContain('.git/hyperneo-stage-contract.md');
    expect(f.starts[0].message).toContain('mandatory first read');
    expect(f.starts[0].message).toContain(head);
    expect(f.starts[0]).toMatchObject({ role: 'verify', provenance: true });
  });
  test.each([
    { mode: 'off', fork: true, sandbox: false },
    { mode: 'on-demand', fork: false, sandbox: false },
    { mode: 'on-demand', fork: true, sandbox: true },
    { mode: 'always', fork: false, sandbox: true },
  ] as const)(
    'stage actors prepare only the preference-requested sandbox: %j',
    async ({ mode, fork, sandbox }) => {
      configureWorkerSandbox(() => mode);
      const f = fixture();
      Object.assign(f.pr, { isCrossRepository: fork });
      f.publish();
      await f.assign();
      await f.assign({ stage: 'verify', candidates: [author] });
      expect(f.starts.map((start) => start.preparation?.sandbox)).toEqual(
        sandbox ? [true, true] : [undefined, undefined]
      );
    }
  );
  test('delivers the short review brief and pinned checkout brief to a reusable independent actor', async () => {
    const f = fixture();
    expect((await f.assign()).ok).toBe(true);
    expect(f.starts[0].preparation).toBeUndefined();
    expect(f.starts[0]).toMatchObject({ role: 'review', provenance: true });
    expect(f.starts[0].message).toContain('## Coding-pack Review brief');
    expect(f.starts[0].message).not.toContain(CODING_REVIEW_BRIEF);
    expect(f.starts[0].message).toContain('- **Acceptance contract**: `artifact:contract`');
    expect(f.starts[0].message).not.toContain('## Reviewer System Contract');
    expect(f.starts[0].message).toContain(
      '- **PR**: https://github.com/synthetic/actors/pull/7 (#7)'
    );
    expect(f.starts[0].message).toContain(`- **Exact head**: \`${head}\``);
    expect(f.starts[0].message).toContain('verdict');
    expect(Buffer.byteLength(f.starts[0].message)).toBeLessThanOrEqual(6000);
    expect(f.starts[0].message).toContain(
      'Your folder is your own worktree across tasks: fetch origin and branch from the latest target, or check out the given PR head; create no other worktrees or clones.'
    );
    await f.assign({ stage: 'verify', candidates: [author] });
    expect(f.starts[1]).toMatchObject({ role: 'verify' });
    expect(f.starts[1].message).toContain('## Coding-pack Verify brief');
    expect(f.starts[1].message).toContain('- **Acceptance contract**: `artifact:contract`');
    expect(f.starts[1].message).toContain(`- **Exact head**: ${head}`);
    expect(f.starts[1].message).not.toContain(QA_SYSTEM_CONTRACT);
    expect(f.starts[1].message).not.toContain('{{');
    expect(Buffer.byteLength(f.starts[1].message)).toBeLessThanOrEqual(6000);
  });
  test('one todo keeps its author and linked fresh reviewer/Verify; repeated calls reuse exact-head assignments', async () => {
    const f = fixture();
    const review = await f.assign();
    const verify = await f.assign({ stage: 'verify', candidates: [author] });
    expect(review).toMatchObject({
      ok: true,
      assignment: {
        actor: { model: reviewer.model, harness: reviewer.adapter },
        ref: { id: 'fresh-1' },
      },
    });
    expect(verify).toMatchObject({ ok: true, assignment: { ref: { id: 'fresh-2' } } });
    await f.assign();
    await f.assign({ stage: 'verify' });
    expect(f.starts).toHaveLength(2);
    expect(f.sessions.readCard('todo')?.ref).toEqual(write);
    expect(f.db.prepare('SELECT id,state FROM neo_todos').all()).toEqual([
      { id: 'todo', state: 'doing' },
    ]);
    expect(Object.keys(f.assignments.read('todo', url, head))).toEqual(['qa', 'review']);
  });
  test('a later review prefers the candidate matching the previous reviewer', async () => {
    const f = fixture();
    const sonnet = { ...reviewer, model: 'claude-sonnet-5-5', effort: 'low' };
    recordTodoRole(
      f.db,
      'todo',
      'review',
      { adapter: reviewer.adapter, id: 'previous' },
      'claude-sonnet-5-5',
      'low'
    );
    expect((await f.assign({ candidates: [author, reviewer, sonnet] })).ok).toBe(true);
    expect(f.starts).toHaveLength(1);
    expect(f.starts[0]).toMatchObject({
      role: 'review',
      adapter: sonnet.adapter,
      model: sonnet.model,
      effort: sonnet.effort,
    });
  });
  test('a later review keeps the selected candidate when none matches the previous reviewer', async () => {
    const f = fixture();
    recordTodoRole(
      f.db,
      'todo',
      'review',
      { adapter: reviewer.adapter, id: 'previous' },
      'claude-sonnet-5-5',
      'high'
    );
    expect((await f.assign()).ok).toBe(true);
    expect(f.starts[0]).toMatchObject({ role: 'review', model: reviewer.model });
  });
  test('an explicit human is an alternative with no reviewer session', async () => {
    const f = fixture();
    expect(await f.assign({ human: 'human-reviewer', candidates: [] })).toMatchObject({
      ok: true,
      assignment: {
        actor: { kind: 'human', id: 'human-reviewer' },
        ref: { adapter: 'human', id: 'human-reviewer' },
      },
    });
    expect(f.starts).toHaveLength(0);
    expect((await f.assign({ stage: 'verify', candidates: [author] })).ok).toBe(true);
  });
  test('missing provenance and same-model review cannot launch; explicit opt-out permits the default', async () => {
    const f = fixture();
    f.pr.body = '';
    f.publish();
    expect(await f.assign()).toMatchObject({
      ok: false,
      reason: expect.stringContaining('author_provenance_required'),
    });
    f.pr.body = 'Agent: gpt-6-sol (effort: high) via codex-desktop';
    f.publish();
    expect(await f.assign({ candidates: [author] })).toMatchObject({
      ok: false,
      reason: expect.stringContaining('same_model'),
    });
    expect(f.starts).toHaveLength(0);
    f.set('provenance', false);
    f.pr.body = '';
    f.publish();
    expect((await f.assign({ candidates: [author] })).ok).toBe(true);
  });
  test('passes a candidate provider to line resolution', async () => {
    const seen: (string | undefined)[] = [];
    const lines: CodingLines = {
      models: () => [],
      active: () => true,
      resolve: async (target) => {
        seen.push(target.provider);
        return { ok: true, value: { model: target.model } };
      },
      rank: async (_kind, candidates) => ({
        ranked: candidates.map((line) => ({ line })),
        skipped: [],
        exhausted: false,
      }),
    };
    const f = fixture(undefined, lines);
    f.db.exec(
      "INSERT INTO neo_concerns (id,title,summary,context,revision,created_at,updated_at) VALUES ('p1','P1','','',1,0,0)"
    );
    f.db.prepare("UPDATE neo_matters SET project_id = 'p1' WHERE id = 'ask'").run();
    const candidate = {
      adapter: 'hyperneo',
      place,
      model: 'claude-opus-5-5',
      effort: 'high',
      provider: 'second',
    };
    const out = await f.assign({ candidates: [author, candidate] });
    expect(out).toMatchObject({ ok: true });
    expect(seen).toContain('second');
  });
  test('forwards a candidate provider to work.start', async () => {
    const f = fixture();
    const candidate = { ...reviewer, adapter: 'hyperneo', provider: 'anthropic' };
    expect((await f.assign({ candidates: [author, candidate] })).ok).toBe(true);
    expect(f.starts[0]).toMatchObject({ provider: 'anthropic' });
  });
  test('shared Review/Verify harness, model and effort preferences reach the started actor', async () => {
    const f = fixture();
    const preferred = { ...reviewer, adapter: 'hyperneo', effort: 'high' };
    for (const stage of ['review', 'verify'])
      for (const [key, value] of Object.entries({
        harness: preferred.adapter,
        model: preferred.model,
        effort: preferred.effort,
      }))
        f.set(`${stage}.${key}`, value);
    expect(await f.assign({ candidates: [reviewer, preferred] })).toMatchObject({
      ok: true,
      assignment: { effort: 'high', actor: { harness: 'hyperneo' }, fallback: [] },
    });
    expect(await f.assign({ stage: 'verify', candidates: [reviewer, preferred] })).toMatchObject({
      ok: true,
      assignment: { effort: 'high', actor: { harness: 'hyperneo' } },
    });
    expect(f.starts.map((start) => start.effort)).toEqual(['high', 'high']);
  });
  test.each([
    'unsupported_model',
    'unsupported_effort',
    'unsupported_preparation',
    'unknown_adapter',
  ] as const)(
    'an unavailable preferred configuration (%s) safely falls back to the qualifying default',
    async (reason) => {
      let f: ReturnType<typeof fixture>;
      const preferred = { ...reviewer, model: 'claude-sonnet-5-5' };
      f = fixture((input, count) =>
        input.model === preferred.model
          ? {
              kind: 'completed',
              value: { ok: false, reason, detail: 'synthetic unavailable' },
            }
          : f.success(input, count)
      );
      f.set('review.model', preferred.model);
      const result = await f.assign({ candidates: [reviewer, preferred] });
      expect(result).toMatchObject({
        ok: true,
        assignment: {
          actor: { model: reviewer.model },
          fallback: expect.arrayContaining([
            expect.stringContaining('using the qualifying default'),
          ]),
        },
      });
      expect(f.starts.map((start) => start.model)).toEqual([preferred.model, reviewer.model]);
    }
  );
  test('uncertain delivery is never retried or recorded as an assignment', async () => {
    const f = fixture(() => ({
      kind: 'completed',
      value: { ok: false, reason: 'not_delivered', detail: 'unknown submission' },
    }));
    expect(await f.assign()).toMatchObject({
      ok: false,
      reason: expect.stringContaining('not_delivered'),
    });
    expect(f.starts).toHaveLength(1);
    expect(f.assignments.read('todo', url, head)).toEqual({});
  });
  test('a new head requires fresh assignments; contract changes and stale/closed PRs refuse before launch', async () => {
    const f = fixture();
    await f.assign();
    expect((await f.assign({ acceptanceContract: 'other' })).ok).toBe(false);
    f.pr.headRefOid = next;
    f.publish();
    expect((await f.assign()).ok).toBe(false);
    f.ledger.stageFacts.observeHead(url, next, 2);
    expect((await f.assign({ head: next, stage: 'verify' })).ok).toBe(false);
    expect((await f.assign({ head: next })).ok).toBe(true);
    expect(f.starts).toHaveLength(2);
    f.pr.state = 'CLOSED';
    f.publish();
    expect((await f.assign({ head: next })).ok).toBe(false);
    expect(f.starts).toHaveLength(2);
  });
  test('Verify cannot reuse the author or reviewer ref', async () => {
    let f: ReturnType<typeof fixture>;
    let reuse = write;
    f = fixture((input, count) =>
      input.title.startsWith('Verify')
        ? {
            kind: 'completed',
            value: {
              ok: true,
              value: {
                ref: reuse,
                title: input.title,
                place,
                status: 'running',
                lastActivityAt: 1,
                model: input.model,
              },
            },
          }
        : f.success(input, count)
    );
    await f.assign();
    expect((await f.assign({ stage: 'verify', candidates: [author] })).ok).toBe(false);
    reuse = { adapter: reviewer.adapter, id: 'fresh-1' };
    expect((await f.assign({ stage: 'verify', candidates: [author] })).ok).toBe(false);
    expect(f.assignments.read('todo', url, head).qa).toBeUndefined();
    expect(f.stops).toEqual([]);
  });
  test('an unavailable policy after startup stops the reviewer without saving an assignment', async () => {
    let f: ReturnType<typeof fixture>;
    f = fixture((input, count) => {
      f.ledger.reviewerPolicyCurrent = async () => {
        throw new Error('worker unavailable');
      };
      return f.success(input, count);
    });
    expect(await f.assign()).toMatchObject({
      ok: false,
      reason: expect.stringContaining('review policy'),
    });
    expect(f.stops).toEqual([{ ref: { adapter: reviewer.adapter, id: 'fresh-1' } }]);
    expect(f.assignments.read('todo', url, head)).toEqual({});
  });
  test('an unconfirmed stop reports the running reviewer instead of inviting another start', async () => {
    let f: ReturnType<typeof fixture>;
    f = fixture(
      (input, count) => {
        f.ledger.reviewerPolicyCurrent = async () => {
          throw new Error('worker unavailable');
        };
        return f.success(input, count);
      },
      undefined,
      () => ({ kind: 'completed', value: { ok: false, reason: 'unavailable', detail: 'offline' } })
    );
    const result = await f.assign();
    expect(result.ok).toBe(false);
    expect(result.reason).toContain(reviewer.adapter);
    expect(result.reason).toContain('fresh-1');
    expect(result.reason).not.toContain('Retry the assignment');
    expect(f.assignments.read('todo', url, head)).toEqual({});
  });
  test('head changes during start stop only the new actor rather than persist stale ownership', async () => {
    let f: ReturnType<typeof fixture>;
    f = fixture((input, count) => {
      f.ledger.stageFacts.observeHead(url, next, 2);
      return f.success(input, count);
    });
    expect((await f.assign()).ok).toBe(false);
    expect(f.stops).toEqual([{ ref: { adapter: reviewer.adapter, id: 'fresh-1' } }]);
    expect(f.assignments.read('todo', url, head)).toEqual({});
  });
  test('assignment retries after a rejected write and keeps its lock under contention', async () => {
    const f = fixture();
    const gateway = new DbGateway(':memory:', f.db);
    const run = gateway.run.bind(gateway);
    gateway.run = (op, args) => {
      if (op.name !== 'coding.assignmentWrites') return run(op, args);
      gateway.run = run;
      return Promise.reject(new Error('Assignment write failed'));
    };
    bindGateway(f.db, gateway);
    try {
      const input = { human: 'explicit-reviewer', candidates: [] };
      expect(await f.invokeAssignment(input)).toMatchObject({
        kind: 'failed',
        code: 'execution_failed',
        message: 'Assignment write failed',
      });
      const results = await Promise.all([f.assign(input), f.assign(input), f.assign(input)]);
      const denied = results.filter(({ reason }) => reason?.includes('already in progress'));
      expect(results.filter(({ ok }) => ok)).toHaveLength(1);
      expect(denied).toHaveLength(2);
      expect(await f.assign(input)).toMatchObject({ ok: true });
      expect(f.starts).toHaveLength(0);
    } finally {
      await gateway.close();
    }
  });

  test('simultaneous assignment requests do not duplicate session starts', async () => {
    let release!: () => void, reached!: () => void;
    const waiting = new Promise<void>((done) => {
        release = done;
      }),
      started = new Promise<void>((done) => {
        reached = done;
      });
    let f: ReturnType<typeof fixture>;
    f = fixture(async (input, count) => {
      reached();
      await waiting;
      return f.success(input, count);
    });
    const first = f.assign();
    await started;
    expect(await f.assign()).toMatchObject({
      ok: false,
      reason: expect.stringContaining('already in progress'),
    });
    release();
    expect((await first).ok).toBe(true);
    expect(f.starts).toHaveLength(1);
  });
});

describe('review place', () => {
  const homeFolder = { ...reviewer, place: { ...place, folder: '/not/a/repository' } };
  const remote = { ...reviewer, place: { ...place, daemon: 'remote-daemon' } };
  test('the newest section inherits its parent folder until it gets its own workspace', async () => {
    const f = fixture();
    f.db.exec(`INSERT INTO neo_concerns(id,title,summary,context,revision,parent_id,created_at,updated_at)
      VALUES ('other','Other','','',1,NULL,1,2), ('child','Section','','',1,'project',1,3)`);
    const add = f.db.prepare('INSERT INTO neo_project_workspaces(alias,project_id) VALUES (?,?)');
    add.run('repo:Synthetic/Actors\u0000legacy', 'other');
    add.run(`folder:${hostname()}\u0000other-folder`, 'other');
    add.run('folder:remote\u0000remote-folder', 'other');
    const folders = () =>
      gatewayFor(f.db).call(
        codingSessionAssignmentReads,
        'projectFolders',
        'synthetic/actors',
        hostname()
      );
    expect(await folders()).toEqual([f.project, 'other-folder']);
    add.run('repository:github.com/synthetic/different', 'child');
    expect(await folders()).toEqual(['other-folder', f.project]);
  });
  test('the reviewer starts in the repository project folder, not the read mirror, and passes start-place admission', async () => {
    const f = fixture();
    expect(await f.assign({ candidates: [homeFolder] })).toMatchObject({ ok: true });
    expect(f.starts[0].place).toEqual({
      machine: hostname(),
      folder: f.project,
      name: 'synthetic/actors',
    });
  });
  test('without a known project folder assignment refuses and starts nobody', async () => {
    const f = fixture();
    const forget = () =>
      f.db.prepare("DELETE FROM neo_project_workspaces WHERE alias LIKE 'folder:%'").run();
    const unknown = { ok: false, reason: expect.stringContaining('has no known project folder') };
    forget();
    expect(await f.assign({ candidates: [homeFolder] })).toMatchObject(unknown);
    expect(f.starts).toHaveLength(0);
    f.db
      .prepare('INSERT INTO neo_project_workspaces (alias, project_id) VALUES (?, ?)')
      .run(`folder:${hostname()}\u0000${f.project}`, 'project');
    expect(await f.assign({ candidates: [homeFolder] })).toMatchObject({ ok: true });
    forget();
    expect(await f.assign({ stage: 'verify', candidates: [author] })).toMatchObject(unknown);
    expect(f.starts).toHaveLength(1);
  });
  test('a candidate on another daemon is never routed to', async () => {
    const f = fixture();
    expect(await f.assign({ candidates: [remote] })).toMatchObject({
      ok: false,
      reason: expect.stringContaining('on this daemon'),
    });
    expect(f.starts).toHaveLength(0);
    expect(await f.assign({ candidates: [remote, reviewer] })).toMatchObject({
      ok: true,
      assignment: {
        fallback: expect.arrayContaining([expect.stringContaining('another daemon were skipped')]),
      },
    });
    expect(f.starts[0].place?.daemon).toBeUndefined();
  });
});

describe('neo.coding.assign with cross-model review', () => {
  test('a configured bot still starts the different-model reviewer, whose result is accepted', async () => {
    const f = fixture();
    f.set('reviewBot', 'fixture-bot');
    f.set('crossModelReview', true);
    const review = await f.assign({ candidates: [reviewer] });
    expect(review).toMatchObject({
      ok: true,
      assignment: { actor: { kind: 'agent', model: reviewer.model }, ref: { id: 'fresh-1' } },
    });
    expect(f.starts).toHaveLength(1);
    const assigned = review.assignment!;
    const results = createOperationRegistry([createCodingResultOperation(f.assignments)]);
    expect(
      await invokeOperation(
        results,
        'neo.coding.result',
        {
          todoId: 'todo',
          ref: assigned.ref,
          fact: {
            url,
            head,
            stage: 'review',
            actor: assigned.actor,
            verdict: 'pass',
            acceptanceContract: 'artifact:contract',
            evidence: ['artifact:review'],
          },
        },
        { source: 'internal', role: 'neo' }
      )
    ).toEqual({ kind: 'completed', value: { ok: true } });
  });
  test('with provenance off, a PR without an Agent line still gets a Review', async () => {
    const f = fixture();
    f.set('provenance', false);
    f.set('crossModelReview', true);
    f.pr.body = '';
    f.publish();
    expect((await f.assign({ candidates: [author] })).ok).toBe(true);
  });
  test('turning provenance off still refuses a same-model reviewer', async () => {
    const f = fixture();
    f.set('provenance', false);
    f.set('crossModelReview', true);
    f.pr.body = 'Agent: gpt-6-sol (effort: high) via codex-desktop';
    f.publish();
    expect(await f.assign({ candidates: [author] })).toMatchObject({
      ok: false,
      reason: expect.stringContaining('same_model'),
    });
    expect(f.starts).toHaveLength(0);
  });
});
