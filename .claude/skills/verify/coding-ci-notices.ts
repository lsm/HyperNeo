import { seedPrOwner } from './seed-pr-owner.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';
import { createCodingPack } from '../../../packages/daemon/src/lib/neo/packs/coding/pack.ts';
import { CodingPrLedgerRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/pr-ledger.ts';
import { CodingPrEventRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/pr-events.ts';
import { CodingPrSweepRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/pr-sweep.ts';
import { createCodingDaemonMergeSweep } from '../../../packages/daemon/src/lib/neo/packs/coding/daemon-merge-sweep.ts';
import { createNeoAttention, neoAttentionDelivery } from '../../../packages/daemon/src/lib/neo/attention/tell.ts';
import { CODING_ATTENTION_KINDS } from '../../../packages/daemon/src/lib/neo/packs/coding/attention.ts';
import type { SpawnFn } from '../../../packages/daemon/src/lib/runtime-spawn/types.ts';
import { CodingTodoPrRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/todo-prs.ts';

const [mode, path] = process.argv.slice(2), run = resolve(path), repo = 'synthetic/notices', worker = 'synthetic-owner';
assert(['reproduce', 'verify', 'stalled'].includes(mode));
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']) assert.equal(process.env[key], undefined);
mkdirSync(join(run, 'evidence'), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
process.env.PATH = `${join(run, 'bin')}:${process.env.PATH}`;
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined, neo: ReturnType<typeof createNeoService> | undefined, ws: WebSocket | undefined;
try {
  app = await createDaemonApp({ config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), verbose: false });
  await app.jobProcessor.stop();
  await app.db.updateGlobalSettings({ neo: { packs: [] } });
  neo = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
  for (const id of ['synthetic-neo', worker]) await app.db.createSession({ id, title: id, workspacePath: join(run, 'home'), createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), status: 'active', config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  neo.repo.reserveBinding({ sessionId: 'synthetic-neo', projectId: null, kind: 'neo' });
  ws = new createLocalSocket(`ws://127.0.0.1:${app.server.port}/ws`);
  await new Promise<void>((done, fail) => { ws!.onopen = () => done(); ws!.onerror = () => fail(new Error('connect')); });
  const rpc = (name: string, input: unknown) => new Promise<any>((done, fail) => {
    const id = crypto.randomUUID(), timer = setTimeout(() => fail(new Error('RPC timeout')), 10000);
    ws!.onmessage = event => { const reply = JSON.parse(String(event.data)); if (reply.id !== id && reply.requestId !== id) return; clearTimeout(timer); if (reply.error) fail(new Error(JSON.stringify(reply.error))); else done(reply.data); };
    ws!.send(JSON.stringify({ id, type: 'REQ', sessionId: 'global', method: 'operation.invoke', data: { name, input }, timestamp: new Date().toISOString(), version: '1.0.0' }));
  });
  assert.equal((await rpc('pack.preferences.set', { pack: 'coding', scope: { kind: 'global', key: '' }, key: 'watchedRepos', value: [repo] })).ok, true);
  for (const [key, value] of Object.entries({ mergePolicy: 'human', humanSignoff: [] })) assert.equal((await rpc('pack.preferences.set', { pack: 'coding', scope: { kind: 'repo', key: repo }, key, value })).ok, true);
  const db = app.db.getDatabase(), ledger = new CodingPrLedgerRepository(db);
  const messages: string[] = [], escalations: string[] = [];
  let terminal = false;
  let sweepAt = Date.now();
  const tellNeo = createNeoAttention({
    kinds: () => CODING_ATTENTION_KINDS,
    read: () => ({ covered: false, latestReportAt: null }),
    ...neoAttentionDelivery(db, () => neo!.defaultSessionId() ?? null),
    dropped: () => {},
  });
  const pack = createCodingPack({ database: () => db, readPrs: async () => [], todoPrs: new CodingTodoPrRepository(db), prLedger: ledger, prEvents: new CodingPrEventRepository(db), prSweep: new CodingPrSweepRepository(db), projectRepos: () => [repo], prSweepDeps: { tell: async (_ref, _key, text) => { messages.push(text); return neo!.sendToRef({ adapter: 'hyperneo', id: worker }, _key, text); }, wake: async () => true }, attend: async event => { escalations.push(String(event.facts.text)); return mode !== 'stalled' || 'told' in await tellNeo(event, sweepAt); }, readLedgerRepo: async () => ({ data: { rateLimit: { remaining: 4000 }, repository: { nameWithOwner: repo, done: { nodes: terminal ? [{ number: 1, title: 'Pending CI', headRefName: 'work', headRefOid: 'a'.repeat(40), state: 'MERGED', isDraft: false, mergeable: 'MERGEABLE', closedAt: new Date().toISOString(), reviewDecision: 'REVIEW_REQUIRED', reviews: { nodes: [] }, files: { nodes: [{ path: 'src/app.ts' }], pageInfo: { hasNextPage: false } }, commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] } }] : [] }, open: { pageInfo: { hasNextPage: false }, nodes: terminal ? [] : [{ number: 1, title: 'Pending CI', headRefName: 'work', headRefOid: 'a'.repeat(40), state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', closedAt: null, reviewDecision: 'REVIEW_REQUIRED', reviews: { nodes: [] }, files: { nodes: [{ path: 'src/app.ts' }], pageInfo: { hasNextPage: false } }, commits: { nodes: [{ commit: { statusCheckRollup: { state: 'PENDING' } } }] } }] } } } }) });
  seedPrOwner(db, repo, { adapter: 'hyperneo', id: worker });
  const now = Date.now();
  const mailboxCount = () => (db.prepare("SELECT count(*) AS count FROM job_queue WHERE queue='mailbox' AND json_extract(payload, '$.to.sessionId') = ?").get(worker) as { count: number }).count;
  if (mode === 'stalled') {
    const ownerInputs = db.prepare("SELECT message FROM work_delivery_inputs WHERE message LIKE '%Read its workflow runs:%' ORDER BY rowid");
    const neoHeld = db.prepare(`SELECT json_extract(payload, '$.message.message.content') AS text
      FROM job_queue WHERE queue = 'neo_notes' AND json_extract(payload, '$.to.sessionId') = 'synthetic-neo'
      AND json_extract(payload, '$.message.message.content') LIKE 'PR sweep: synthetic/notices#1 %'`);
    const observations = [];
    for (const minutes of [0, 35, 64, 65, 70, 84, 85, 104, 105, 180]) {
      sweepAt = now + minutes * 60_000;
      await pack.sweep!(sweepAt);
      observations.push({ minutes, ownerInputs: ownerInputs.all().length, neoWakes: neoHeld.all().length });
    }
    const reminders = ownerInputs.all() as { message: string }[];
    const wakes = neoHeld.all() as { text: string }[];
    const result = { state: ledger.list()[0]?.state, observations, reminders, wakes };
    writeFileSync(join(run, 'evidence/stalled-ci.json'), JSON.stringify(result, null, 2));
    assert.equal(result.state, 'waiting_ci');
    assert.deepEqual(observations.map(row => row.ownerInputs), [0, 0, 0, 1, 1, 1, 2, 2, 2, 2]);
    assert.deepEqual(observations.map(row => row.neoWakes), [0, 0, 0, 0, 0, 0, 0, 0, 1, 1]);
    for (const { message } of reminders) assert.match(message, /Read its workflow runs:.*push an empty commit/);
    assert.match(wakes[0].text, /synthetic\/notices#1/);
    console.log('Owner delivery queue: 2 reminders. Neo attention: 1 held escalation.');
  } else {
    for (const minutes of [0, 20, 40, 60]) await pack.sweep!(now + minutes * 60_000);
    const result = { state: ledger.list()[0]?.state, messages, escalations, ownerMailboxCount: mailboxCount() };
    writeFileSync(join(run, 'evidence/ci-notices.json'), JSON.stringify(result, null, 2));
    assert.equal(result.state, 'waiting_ci');
    if (mode === 'reproduce') assert(messages.some(text => text.includes('CI is still running')));
    else {
      assert.equal(messages.length, 0); assert.equal(escalations.length, 0);
      assert.equal(result.ownerMailboxCount, 0);
      const url = `https://github.com/${repo}/pull/1`, head = 'a'.repeat(40);
      await ledger.write('daemonMerge', { kind: 'begin', url, head, actor: 'daemon:coding-sweep', at: now + 1 });
      await ledger.write('daemonMerge', { kind: 'finish', url, head, commit: 'b'.repeat(40), at: now + 2 });
      terminal = true;
      const spawn: SpawnFn = (args) => {
        let data: unknown = { url, body: '', state: 'MERGED', headRefOid: head, baseRefOid: 'd'.repeat(40), isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', author: { login: 'author' }, changedFiles: 1, files: [{ path: 'src/app.ts' }], labels: [], mergeCommit: { oid: 'b'.repeat(40) } };
        if (args.some(arg => arg.includes('CodingMergeFiles'))) data = [{ data: { repository: { pullRequest: { headRefOid: head, baseRefOid: 'd'.repeat(40), files: { nodes: [{ path: 'src/app.ts' }], pageInfo: { hasNextPage: false, endCursor: null } } } } } }];
        else if (args.includes('graphql')) data = { data: { repository: { pullRequest: { url, headRefOid: head, reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } };
        else if (args.some(arg => arg.endsWith('/labels'))) data = [[]];
        else if (args.some(arg => arg.endsWith('/reviews'))) data = [[]];
        else if (args[2] === 'checks') data = [{ name: 'Required', bucket: 'pass', link: url + '/checks' }];
        const page = args.includes('per_page=100');
        return { stdout: new Response((page ? 'HTTP/2.0 200 OK\r\n\r\n' : '') + JSON.stringify(page ? (data as unknown[])[0] : data)).body, stderr: new Response('').body, exited: Promise.resolve(0), exitCode: 0, kill() {} };
      };
      const events = new CodingPrEventRepository(db);
      await createCodingDaemonMergeSweep(() => db, ledger, events, { tell: async (ref, key, text) => { messages.push(text); return neo!.sendToRef(ref, key, text); }, attend: async () => true }, spawn)(now + 61 * 60_000);
      await pack.sweep!(now + 61 * 60_000);
      await pack.sweep!(now + 62 * 60_000);
      assert.equal(messages.length, 1); assert(messages[0].includes('Merge confirmed:'));
      writeFileSync(join(run, 'evidence/merged-notices.json'), JSON.stringify({ messages }, null, 2));
    }
    console.log(JSON.stringify(result));
  }
} finally { ws?.close(); await neo?.dispose(); await app?.cleanup(); }
