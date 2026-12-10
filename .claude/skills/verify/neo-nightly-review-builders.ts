import assert from 'node:assert/strict';
import { copyFileSync, chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import {
  buildNightlyReport,
  nightlyReviewWindow,
  nightlyLines,
  selectNightlyModel,
} from '../../../packages/daemon/src/lib/neo/nightly-review-builders.ts';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { neoPublicationWrites } from '../../../packages/daemon/src/storage/repositories/neo-publication-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import type { NeoPublication } from '../../../packages/shared/src/types/neo-publication.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
mkdirSync(join(run, 'evidence'));
copyFileSync(join(import.meta.dir, 'gh-stub.sh'), join(run, 'bin/gh'));
chmodSync(join(run, 'bin/gh'), 0o755);
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    disableWorktrees: true,
  },
  verbose: false,
});
const hub = new MessageHub({ defaultSessionId: 'global' });
assert(app.server.port > 0 && app.server.port !== 8399);
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (url) =>
    new WebSocket(url, { headers: { authorization: `Bearer ${readLocalCredential()}` } }),
});
try {
  await app.spaceRuntimeService?.ready();
  await app.jobProcessor.stop();
  const root = await app.sessionManager.createSession({
    sessionId: `neo:${crypto.randomUUID()}`, title: 'Synthetic Neo',
  });
  const repo = new NeoRepository(app.db.getDatabase());
  assert(repo.reserveBinding({ sessionId: root, kind: 'neo', projectId: null }));
  const conversationId = repo.conversationId();
  assert(conversationId);
  hub.registerTransport(transport);
  await transport.initialize();

  const rootModel = { id: 'root', alias: 'root', provider: 'anthropic', available: true };
  const sibling = { ...rootModel, id: 'sibling', alias: 'sibling' };
  const other = { ...rootModel, id: 'alternate', provider: 'example' };
  const neo = { model: rootModel.id, provider: rootModel.provider };
  const spring = nightlyReviewWindow(new Date('2026-03-08T07:10:00Z'));
  const fall = nightlyReviewWindow(new Date('2026-11-01T08:10:00Z'));
  assert.equal(spring.until - spring.from, 23 * 3_600_000);
  assert.equal(fall.until - fall.from, 25 * 3_600_000);
  const healthy = { healthy: true };
  const cases = [
    { window: spring, models: [rootModel, sibling, other], reason: 'different_provider',
      otherProvider: healthy, modelLine: 'example / alternate (a different provider from Neo)' },
    { window: fall, models: [rootModel, sibling, other], reason: 'different_model',
      otherProvider: { healthy: true, limitedUntil: fall.until + 1 },
      modelLine: 'anthropic / sibling (a different model from Neo)' },
    { window: nightlyReviewWindow(new Date('2026-11-02T08:10:00Z')), models: [rootModel],
      reason: 'same_model', otherProvider: healthy,
      modelLine: 'anthropic / root (the same model as Neo; no other was available)' },
  ];
  let retries = 0;
  for (const entry of cases) {
    const facts = new Map([[rootModel.provider, healthy], [other.provider, entry.otherProvider]]);
    const chosen = selectNightlyModel(
      neo,
      nightlyLines(neo, entry.models, facts, entry.window.until, [])
    );
    assert(chosen);
    assert.equal(chosen.reason, entry.reason);
    const report = buildNightlyReport(conversationId, { window: entry.window, selection: chosen }, {}, '', 'en');
    writeFileSync(join(run, 'evidence', report.filename), report.markdown);
    const receipt = await app.db.gateway.call(neoPublicationWrites, 'append', report.publication);
    assert(receipt.accepted && receipt.created);
    const replay = await app.db.gateway.call(neoPublicationWrites, 'append', report.publication);
    assert(replay.accepted && !replay.created);
    assert.equal(replay.publication.sequence, receipt.publication.sequence);
    const changed = buildNightlyReport(conversationId, { window: entry.window, selection: chosen }, { done: 'Changed draft' }, '', 'en');
    const conflict = await app.db.gateway.call(neoPublicationWrites, 'append', changed.publication);
    assert.deepEqual(conflict, { accepted: false, reason: 'publication_conflict' });
    retries++;
  }
  const page = await hub.request<{ ok: boolean; items: NeoPublication[] }>('operation.invoke', {
    name: 'neo.publication.read', input: { conversationId, after: 0, limit: 100 },
  });
  assert(page.ok && page.items.length === cases.length);
  for (const entry of cases) {
    const report = page.items.find((item) => item.shortText?.includes(entry.window.date));
    assert(report?.shortText?.includes(entry.modelLine));
    assert.equal(report.shortText.match(/^- /gm)?.length, 1);
    assert.match(report.shortText, /^- Nothing for: Done; .*Suspicious$/m);
    assert(!report.fullText.includes('Changed draft'));
  }
  const evidence = { published: page.items, retries, windows: [spring, fall] };
  writeFileSync(join(run, 'evidence', 'nightly-review-builders.json'), JSON.stringify(evidence, null, 2));
  console.log(`Read ${page.items.length} reports, one per date, for all selection tiers. ${retries} replays reused their receipt. Observed 23- and 25-hour reporting windows.`);
} finally {
  await transport.close();
  hub.cleanup();
  await app.cleanup();
}
