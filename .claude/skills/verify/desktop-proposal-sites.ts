import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { verifyAnsweredCardsWeb } from './answered-card-records-web.ts';
import { approveStandaloneProposal } from './accepted-ask-fixtures.ts';

const run = resolve(process.argv.at(-1)!);
const before = process.argv.includes('--before');
const data = join(run, 'data');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY'])
  assert(!process.env[name]);
assert(!existsSync(data));
mkdirSync(join(run, 'evidence'));
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 2\n', { mode: 0o700 });

const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(data, 'daemon.db') }),
    disableWorktrees: true,
  },
  verbose: false,
});
const sessionId = `neo:${crypto.randomUUID()}`;
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  createSocket: createLocalSocket,
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
});
hub.registerTransport(transport);
type Reply = {
  ok: boolean;
  reason?: string;
  proposal?: { questionId: string };
  matter?: { desktopApps?: { sites?: string[] }[] };
};
const mcp = createOperationMcpHandler(
  () => app.sessionManager.getOperationRegistry(),
  () => ({ role: 'neo', sessionId })
);
const neo = async (name: string, input: unknown): Promise<Reply> => {
  const reply = await mcp({ name, input });
  const text = (reply.content[0] as { text: string }).text;
  return reply.isError ? { ok: false, reason: text } : JSON.parse(text);
};
const human = async (name: string, input: unknown) => {
  const reply = await hub.request<Reply & { value?: Reply }>('operation.invoke', { name, input });
  return reply.value ?? reply;
};
const sites = ['https://shop.example', 'https://pay.example'];
const draft = {
  title: 'Order printer paper',
  request: 'Order a box of printer paper?',
  sourcePlan: null, goal: false,
  desktopApps: ['com.apple.Safari'],
  desktopSites: sites,
};
const results: Record<string, unknown> = {};
try {
  await transport.initialize();
  const opened = await neo('neo.matter.propose', draft);
  assert(opened.ok && opened.proposal, JSON.stringify(opened));
  const questionId = opened.proposal.questionId;
  const store = new NeoAskTodoRepository(app.db.getDatabase());
  const text = store.getQuestion(questionId)!.text;
  results.cardText = text;
  if (!before) {
    assert(text.includes('🖥 Safari (https://shop.example, https://pay.example), 1Password.'), text);
    const same = await neo('neo.matter.propose', { ...draft, desktopSites: [...sites].reverse() });
    assert.equal(same.proposal?.questionId, questionId, JSON.stringify(same));
    const refusals = {
      otherSites: await neo('neo.matter.propose', { ...draft, desktopSites: ['https://shop.example'] }),
      noSites: await neo('neo.matter.propose', { ...draft, desktopSites: undefined }),
      noScope: await neo('neo.matter.propose', { title: draft.title, request: draft.request, sourcePlan: null, goal: false }),
      noBrowser: await neo('neo.matter.propose', {
        title: 'Mail the note', request: 'Mail the note?', sourcePlan: null, goal: false,
        desktopApps: ['com.apple.mail'], desktopSites: sites,
      }),
      notOrigin: await neo('neo.matter.propose', {
        title: 'Other shop', request: 'Order elsewhere?', sourcePlan: null, goal: false,
        desktopApps: ['com.apple.Safari'], desktopSites: ['https://shop.example/cart'],
      }),
    };
    results.refusals = refusals;
    for (const key of ['otherSites', 'noSites', 'noScope'] as const)
      assert.match(refusals[key].reason ?? '', /desktop_apps_need_new_card/, key);
    assert.match(refusals.noBrowser.reason ?? '', /desktop_sites_need_browser/);
    assert.equal(refusals.notOrigin.ok, false);
  }
  writeFileSync(join(run, 'browser-card.json'), JSON.stringify({ questionId, before }));
  const pairing = await hub.request<{ ok: boolean; code: string }>('operation.invoke', {
    name: 'device.pair.create', input: { kind: 'human', name: 'Synthetic sites browser' },
  });
  assert(pairing.ok);
  await verifyAnsweredCardsWeb(app, run, 'en', 'standalone', pairing.code, 'desktop-proposal-sites-web.mjs');
  const matter = await approveStandaloneProposal(store, opened, (id: string) =>
    human('neo.question.answer', { questionId: id, answer: 'yes' })
  );
  results.matterApps = store.getMatter(matter.id)?.desktopApps;
  if (!before) {
    assert.deepEqual(results.matterApps, [
      { bundleId: 'com.apple.Safari', name: 'Safari', seen: 'all', sites },
    ]);
    const { title, request, sourcePlan } = draft;
    const sitesOnly = await neo('neo.matter.propose', { title, request, sourcePlan, goal: false, desktopSites: sites });
    assert.match(sitesOnly.reason ?? '', /desktop_apps_need_new_card/);
    const reused = await neo('neo.matter.propose', { title, request, sourcePlan, goal: false });
    assert.deepEqual(reused.matter?.desktopApps?.[0]?.sites, sites, JSON.stringify(reused));
    Object.assign(results, { sitesOnly, reused });
  }
  console.log(`PASS desktop proposal sites ${before ? 'before' : 'after'}: card, refusals and matter scope`);
} finally {
  try {
    await transport.close();
    hub.cleanup();
    await app.cleanup();
  } finally {
    writeFileSync(join(run, 'evidence/desktop-proposal-sites.json'), JSON.stringify(results, null, 2));
  }
}
