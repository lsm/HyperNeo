process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoMatterRepository } from '../../../packages/daemon/src/storage/repositories/neo-matter-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { SessionGoalRepository } from '../../../packages/daemon/src/storage/repositories/session-goal-repository.ts';
import { createWebSocketHandlers } from '../../../packages/daemon/src/routes/setup-websocket.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const [label, directory] = process.argv.slice(2);
const run = resolve(directory);
const report = label?.startsWith('summary-report-');
const phone = label.includes('-phone-');
const count = Number(/-n(\d+)/.exec(label ?? '')?.[1] ?? 200);
const refreshes = Number(process.env.PERF_REFRESHES ?? 20);
const throttle = Number(process.env.PERF_CPU_THROTTLE ?? 4);
assert(label);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const path of ['workspace', 'evidence']) mkdirSync(join(run, path), { recursive: true });
const network = globalThis.fetch;
globalThis.fetch = (() => {
  throw new Error('External HTTP disabled');
}) as typeof fetch;
const { chromium } = createRequire(join(process.env.NODE_PATH ?? '', 'x'))('playwright');
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  createSocket: (url) => createLocalSocket(url, join(run, 'data/local-rpc.credential')),
});
hub.registerTransport(transport);
let front: ReturnType<typeof Bun.serve> | undefined;
let browser: { close(): Promise<void> } | undefined;
const evidence: Record<string, unknown> = { label, count, refreshes, throttle, passed: false };
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  await transport.connect();
  await app.db.updateGlobalSettings({ language: 'en' });
  const root = 'neo:10000000-0000-4000-8000-000000013600';
  const now = Date.now();
  await app.db.createSession({
    id: root,
    title: 'Synthetic goals',
    workspacePath: join(run, 'workspace'),
    createdAt: new Date(now).toISOString(),
    lastActiveAt: new Date(now).toISOString(),
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
  });
  const db = app.db.getDatabase();
  new NeoRepository(db).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const fromMatter = label.startsWith('editor-matter');
  if (fromMatter) {
    const store = new NeoMatterRepository(db);
    const matter = store.openMatter({id: 'speech-matter', sessionId: root, title: 'Improve recognition', request: 'Check accuracy', projectId: null, originMessageId: null, createdAt: now - 9000});
    const todo = store.addTodo('baseline', matter.id, {title: 'Evaluate baseline', doneWhen: 'Baseline observed', check: null, instruction: null, named: null}, now - 8000);
    store.updateTodo(todo, {state: 'done', report: 'Baseline is 8%', evidence: 'Evaluation log'}, now - 5000);
    store.addTodo('measure', matter.id, {title: 'Compare checkpoints', doneWhen: 'Compared', check: null, instruction: null, named: null}, now - 1000);
    store.askQuestion('dataset', matter.id, {text:'Which evaluation set?',kind:'yesno',options:null,multiple:false,noLabel:null,yesLabel:null},now);
  }
  const goals = new SessionGoalRepository(db);
  const round = db.prepare(`INSERT INTO goal_rounds (id, goal_id, number, started_at, ended_at, observed_revision, event_cursor, outcome, note) VALUES (?, ?, ?, ?, ?, 0, 0, 'wait', '')`);
  let linked: string | undefined;
  const outside = label.startsWith('matter-link-other-') ? await app.sessionManager.createSession({ title: 'Separate goal owner' }) : null;
  for (let i = 0; i < count + (outside ? 1 : 0); i++) {
    const goal = goals.create(i === count && outside ? outside : root, { title: `Goal ${i} of the synthetic goal list`, doneTest: `Synthetic result ${i} observed`, ...(report ? { stepLimit: 2 } : {}) }, now - i * 60_000);
    if (report) {
      const store = new NeoMatterRepository(db);
      const matter = store.openMatter({id: 'invoice-matter', sessionId: root, title: 'Reconcile accounts', request: 'Check invoices', projectId: null, originMessageId: null, createdAt: now - 9000});
      const todo = store.addTodo('deposit-proof', matter.id, {title: 'Inspect deposit records', doneWhen: 'Six records verified', check: null, instruction: null, named: null}, now - 8000);
      store.updateTodo(todo, {state: 'done', report: 'All deposits matched', evidence: 'Receipt list'}, now - 5000);
      db.prepare(`INSERT INTO goal_steps (id, goal_id, title, done_when, instruction, sink_ref, status, outcome, handoff, created_at, settled_at)
        VALUES ('invoice', ?, 'Compare deposits', 'Verify receipts', '', ?, 'settled', 'done', 'Later revision', ?, ?)`).run(goal.id, todo.id, now - 8000, now - 3000);
      db.prepare(`INSERT INTO goal_events (goal_id, seq, at, kind, by, detail)
        VALUES (?, 2, ?, 'settle', 'goals', ?)`).run(goal.id, now - 5000, JSON.stringify({
          stepId: 'invoice', outcome: 'done', handoff: 'Bank export matched',
        }));
    }
    if ((label.startsWith('matter-link-') || label.startsWith('editor-linked-') || label.startsWith('editor-matter-resume-')) && i === (outside ? count : 1)) {
      const store = new NeoMatterRepository(db);
      const matter = store.openMatter({id:'linked-matter', title:'Improve recognition', sessionId:root, projectId:null,originMessageId:null,request:'Keep measuring',createdAt:now});
      assert(store.linkMatterGoal(matter.id, goal.id, now));
      store.askQuestion('check-evaluation', matter.id, { text:'Use the frozen dataset?', kind:'yesno', options:null,multiple:false,noLabel:null,yesLabel:null }, now);
      if (label.includes('-closed-')) goals.update(goal, { status: 'archived' }, now);
      linked = goal.id;
    }
    for (let n = 1; n <= 3; n++) round.run(crypto.randomUUID(), goal.id, n, now - i * 60_000 - (3 - n) * 3_600_000, now - i * 60_000 - (3 - n) * 3_600_000 + 1000);
  }
  const summary = label.startsWith('summary-');
  const until = now + 86400000;
  if (summary) {
    db.prepare('UPDATE neo_goals SET planner = ? WHERE owner_session_id = ?').run(
      JSON.stringify({ provider: 'anthropic', model: 'sonnet', effort: 'off' }), root
    );
    db.prepare(`UPDATE goal_rounds SET wait_until = ?, measure = ?,
      observed_revision = (SELECT revision - 1 FROM neo_goals WHERE id = goal_rounds.goal_id),
      event_cursor = (SELECT COALESCE(MAX(seq), 0) FROM goal_events WHERE goal_id = goal_rounds.goal_id)
      WHERE number = 3`).run(until, JSON.stringify({ observed: 'Six invoices verified', verdict: 'near', from: report ? [2] : [1] }));
  }
  const dist = resolve('packages/web/dist');
  assert(existsSync(join(dist, 'neo/index.html')));
  front = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request, server) {
      const refusal = await app.guardRequest(request);
      if (refusal) return refusal;
      const path = new URL(request.url).pathname;
      if (path === '/ws') {
        const device = await app.authenticateUpgrade(request, '127.0.0.1');
        if (!device) return new Response('Unauthorized', { status: 401 });
        if (server.upgrade(request, { data: { connectionSessionId: 'global', device } })) return;
        return new Response('Upgrade failed', { status: 500 });
      }
      const file = Bun.file(join(dist, path === '/neo' ? 'neo/index.html' : path));
      return (await file.exists()) ? new Response(file) : new Response('Not found', { status: 404 });
    },
    websocket: createWebSocketHandlers(app.transport, app.sessionManager),
  });
  assert.notEqual(front.port, 8399);
  const opened = await chromium.launch({ headless: true, ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}) });
  browser = opened;
  const paired = await hub.request<{ ok: boolean; code: string }>('operation.invoke', { name: 'device.pair.create', input: { kind: 'human', name: 'Synthetic list browser' } });
  assert(paired.ok);
  const pairBase = `http://127.0.0.1:${app.server.port}`;
  const pairing = await opened.newContext();
  const response = await pairing.request.post(`${pairBase}/pair`, { headers: { origin: pairBase }, data: { code: paired.code, name: 'Synthetic list browser' } });
  assert.equal(response.status(), 200);
  const storageState = await pairing.storageState();
  await pairing.close();
  const context = await opened.newContext({ storageState, viewport: phone ? {width:390,height:844} : { width: 1024, height: 1366 }, colorScheme: phone ? 'dark' : 'light' });
  const page = await context.newPage();
  if (phone) await page.addInitScript(() => {
    document.addEventListener('DOMContentLoaded', () => {document.documentElement.style.fontSize = '125%';});
  });
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
  const metrics = async () => {
    const { metrics: all } = await cdp.send('Performance.getMetrics');
    const pick = (name: string) => all.find((metric: { name: string }) => metric.name === name).value * 1000;
    return { script: pick('ScriptDuration'), layout: pick('LayoutDuration') + pick('RecalcStyleDuration'), task: pick('TaskDuration') };
  };
  const cards = page.locator('[data-neo-goal]:visible');
  await page.goto(`http://127.0.0.1:${front.port}/neo`);
  const work = page.getByRole('button', { name: /^Your work/ });
  await work.first().waitFor({ timeout: 30_000 });
  if (await work.first().isVisible()) await work.first().click();
  await page.waitForTimeout(1500);
  if (linked && !label.startsWith('editor-')) {
    await page.getByRole('button',{name:'View goal',exact:true}).first().press('Enter',{timeout:5000});
    await page.locator(`[data-neo-goal-page="${linked}"]:visible`).first().waitFor({timeout:5000});
    await page.screenshot({path:join(run,'evidence/linked-goal.png'), animations:'disabled'});
    await page.locator(`[data-neo-goal-page="${linked}"] h3:focus`).first().waitFor({timeout:5000});
    await page.getByRole('button',{name:'Back to goals'}).press('Enter');
    await cards.nth(1).waitFor({timeout:5000});
    assert.equal(await cards.count(), 2, 'Back did not reveal both goals');
    if (outside) assert.equal(await page.locator(`[data-neo-goal="${linked}"]`).count(), 0, 'Back mixed another owner into Goals');
    else assert.equal(await page.evaluate(() => document.activeElement?.closest('[data-neo-goal]')?.getAttribute('data-neo-goal')), linked, 'Back lost the selected goal');
    await page.screenshot({path:join(run,'evidence/return-goal.png'), animations:'disabled'});
    assert.equal(goals.list(root, true).length, 2);
    evidence.linkedGoal = linked;
  }
  const openStart = await metrics();
  if (label.includes('-openprofile')) {
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.setSamplingInterval', { interval: 500 });
    await cdp.send('Profiler.start');
  }
  const clickedAt = Date.now();
  if (!linked || label.startsWith('editor-')) await page.locator('[data-work-tabs]:visible button').filter({ hasText: /^Goals$/ }).first().click();
  await cards.first().waitFor({ timeout: 30_000 });
  await page.waitForFunction((n) => [...document.querySelectorAll('[data-neo-goal]')].filter((row) => row.checkVisibility()).length >= n, count, { timeout: 60_000 });
  evidence.openWallMs = Date.now() - clickedAt;
  await page.waitForTimeout(1500);
  const openEnd = await metrics();
  if (label.includes('-openprofile')) {
    const { profile } = await cdp.send('Profiler.stop');
    writeFileSync(join(run, `evidence/${label}.cpuprofile`), JSON.stringify(profile));
  }
  evidence.openTaskMs = +(openEnd.task - openStart.task).toFixed(1);
  evidence.openScriptMs = +(openEnd.script - openStart.script).toFixed(1);
  evidence.openLayoutMs = +(openEnd.layout - openStart.layout).toFixed(1);
  evidence.rowsAtOpen = await cards.count();
  assert.equal(evidence.rowsAtOpen, count);
  const before = await metrics();
  for (let i = 0; i < refreshes; i++) {
    app.messageHub.event('neo.changed', {});
    await page.waitForTimeout(600);
  }
  const after = await metrics();
  evidence.perRefreshTaskMs = +((after.task - before.task) / refreshes).toFixed(2);
  await page.screenshot({ path: join(run, `evidence/${label}.png`) });
  if (summary) {
    const expected = await page.evaluate(
      (deadline: number) => new Date(deadline).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' }),
      until
    );
    const row = cards.first();
    const list = await row.innerText();
    evidence.list = list;
    await row.getByRole('button', { name: /^Open goal/ }).click();
    await page.getByRole('button', { name: 'Back to goals' }).waitFor();
    if (report) {
      assert(!list.includes('Bank export matched'));
      const toggle = page.getByRole('button', { name: 'Step reports', exact: true });
      await toggle.press('Enter', { timeout: 5000 });
      await page.getByText('Bank export matched', { exact: true }).waitFor({ timeout: 5000 });
    }
    const detail = await page.locator('[data-neo-goals]:visible').first().innerText();
    if (report) {
      assert(detail.includes('Bank export matched'));
      assert(detail.includes('Steps remaining: 1 of 2'), detail);
      assert(await page.locator('[data-neo-goal-page]:visible').first().evaluate(el => el.scrollWidth <= el.clientWidth));
    }
    evidence.detail = detail;
    await page.screenshot({ path: join(run, `evidence/${label}-detail.png`) });
    for (const view of [list, detail]) {
      assert(view.includes('Six invoices verified'), view);
      assert(view.includes('Next check: ' + expected), view);
      assert(!view.includes('Deciding the next step'), view);
    }
  }
  if (report) {
    await page.getByRole('button', { name: 'Open the todo — Compare deposits' }).click({ timeout: 5000 });
    await page.locator('#neo-ref-todo-deposit-proof:visible').first().waitFor({ timeout: 5000 });
    await page.screenshot({ path: join(run, 'evidence/report-todo.png'), animations: 'disabled' });
    evidence.linkedTodo = 'deposit-proof';
  }
  if (label.startsWith('editor-partial-')) {
    page.setDefaultTimeout(5000);
    const button = (name: string) => page.getByRole('button', { name, exact: true }).first();
    const editor = page.getByRole('region', { name: 'Goal preview' });
    await button('+ New goal').click();
    await editor.getByRole('textbox').fill('Check recognition');
    await button('Continue').click();
    await editor.getByRole('textbox').fill('Do not use new data');
    await button('Just one run').click();
    const text = await page.locator('.neo-composer-dock textarea:visible').first().inputValue();
    assert(text.includes('One task only: Check recognition') && text.includes('Do not use new data'), text);
    assert.equal(goals.list(root, true).length, count);
    evidence.once = { goalsCreated: 0, retainedAnswer: true };
  } else if (label.startsWith('editor-')) {
    page.setDefaultTimeout(5000);
    const button = (name: string) => page.getByRole('button', { name, exact: true }).first();
    const editor = page.getByRole('region', { name: 'Goal preview' });
    const fields = ['Improve recognition', 'Error below 5%', 'Evaluation dataset'];
    const composer = page.locator('.neo-composer-dock textarea:visible').first();
    const chat = label.startsWith('editor-chat');
    const manual = label.includes('-manual-');
    const source = manual ? 'Improve recognition' : 'Keep training until word error rate falls below 5%';
    if (chat) {
      await button('Close work list').click();
      await composer.fill('Train one round');
      assert.equal(await button('Preview as goal').count(), 0);
      await composer.fill('Tell me every morning');
      assert.equal(await button('Preview as goal').count(), 0);
      await composer.fill('Keep reminding me every morning until Friday');
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await button('Preview as goal').count(), 0, 'Recurring reminder was offered as a goal');
      await composer.fill('Keep sending a reminder every morning until Friday');
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await button('Preview as goal').count(), 0, 'Reminder delivery was offered as a goal');
      await composer.fill(source);
      await page.screenshot({path:join(run,'evidence/chat-goal.png'), animations:'disabled'});
      const openPreview = async () => {
        if (manual) {
          assert.equal(await button('Preview as goal').count(), 0);
          await page.locator('button[aria-controls="neo-preview-work-panel"]:visible').first().click();
          await button('Use chat draft').press('Enter');
        } else await button('Preview as goal').click();
      };
      await openPreview();
      await editor.getByText(manual ? source : 'Keep training', {exact:true}).waitFor();
      await editor.getByLabel(manual ? 'Done when' : 'Where to check the result').waitFor();
      await editor.getByRole('button', {name:'Cancel'}).click();
      assert.equal(await composer.inputValue(), source);
      await openPreview();
    } else if (fromMatter) {
      await page.locator('[data-work-tabs]:visible button').filter({ hasText: /^Inbox/ }).first().click();
      await page.locator('[data-ask="speech-matter"]:visible').getByRole('button',{name:'Matter actions'}).first().click();
      await page.getByText('Follow as a goal', {exact:true}).first().click();
      await editor.getByText('Matter: Improve recognition').waitFor();

    } else {
    await button('+ New goal').click();
    await editor.getByRole('textbox').fill('Discard this draft');
    await editor.getByRole('button', { name: 'Cancel' }).click();
    await button('+ New goal').click();
    assert.equal(await editor.getByRole('textbox').inputValue(), '');
    }
    for (const text of chat ? fields.slice(manual ? 1 : 2) : fromMatter ? fields.slice(1) : fields) {
      await editor.getByRole('textbox').fill(text);
      if (text === fields[0]) {
        const tab = (name: RegExp) => page.locator('[data-work-tabs]:visible button').filter({ hasText: name }).first();
        await tab(/^Inbox/).click();
        assert.equal(await editor.isVisible(), false);
        if (linked) {
          await button('View goal').press('Enter');
          await page.locator(`[data-neo-goal-page="${linked}"] h3:focus`).first().waitFor();
          assert.equal(await editor.isVisible(), false);
          await button('Resume draft').press('Enter');
        } else await tab(/^Goals$/).click();
        assert.equal(await editor.getByRole('textbox').inputValue(), text);
        assert(await editor.getByRole('textbox').evaluate(node => node === document.activeElement), 'returning to the draft lost keyboard focus');
      }
      await editor.getByRole('button', { name: 'Continue' }).click();
    }
    if (fromMatter) {
      await editor.getByText('Compare checkpoints').waitFor();
      await editor.getByText('Baseline is 8%').waitFor();
    }
    const editLimit = button('Edit Time and spending limits');
    await editLimit.click();
    await editor.getByRole('textbox').fill('Two runs');
    await button('Update preview').press('Enter');
    assert(await editLimit.evaluate(node => node === document.activeElement));
    await page.keyboard.press('Enter');
    await editor.getByRole('textbox').fill('Discard me');
    await button('Cancel edit').press('Enter');
    assert(await editLimit.evaluate(node => node === document.activeElement));
    if (label.includes('-matter-edit-')) {
      await editLimit.evaluate(node => {
        const draft = Array.from(node.closest('section')!.querySelectorAll('button')).find(button => button.textContent === 'Draft for review')!;
        draft.click();
        node.click();
      });
      await editor.getByRole('textbox').or(composer).first().waitFor();
      const editing = await editor.getByRole('textbox').isVisible();
      console.log('Still editing after requesting a draft:', editing);
      assert(editing);
    } else await page.keyboard.press('Enter');
    await editor.getByRole('textbox').fill('One run');
    if (label.includes('-cap-')) {
      const steps = editor.getByRole('spinbutton');
      assert(await steps.isVisible(), 'Missing step limit in limits editor');
      await steps.fill('2');
    }
    await button('Update preview').click();
    assert.equal(await editor.locator('del').innerText(), 'One check. No new spending.');
    await page.screenshot({path:join(run,'evidence/preview.png'), animations:'disabled'});
    if (chat) {
      await editor.getByText(manual ? fields[1] : 'word error rate falls below 5%', {exact:true}).waitFor();
      await button('Close work list').click();
      await composer.fill('Keep my new message intact');
      await page.locator('button[aria-controls="neo-preview-work-panel"]:visible').first().click();
      assert(await button('Draft for review').isDisabled(), 'New chat text was not protected');
      await button('Close work list').click();
      assert.equal(await composer.inputValue(), 'Keep my new message intact');
      await composer.fill(source);
      await page.locator('button[aria-controls="neo-preview-work-panel"]:visible').first().click();
    }
    if (fromMatter && linked) {
      await page.locator('[data-work-tabs]:visible button').filter({hasText:/^Inbox/}).first().click();
      await button('View goal').press('Enter');
      await page.locator(`[data-neo-goal-page="${linked}"] h3:focus`).first().waitFor();
      await button('Resume draft').press('Enter');
      await editor.getByText('Matter: Improve recognition').waitFor();
      const updated = await editor.locator('dd').filter({has:page.locator('del')}).innerText();
      assert(updated.endsWith('One run'), updated);
      evidence.resumed = { matterRetained:true, editsRetained:true };
    }
    const closed = label.includes('-closed-');
    if (closed) {
      const store = new NeoMatterRepository(db);
      store.settleMatter(store.getMatter('speech-matter')!, 'done', 'Result accepted', Date.now());
    }
    const progress = label.includes('-progress-');
    if (progress) new NeoMatterRepository(db).addTodo('second', 'speech-matter', {title: 'Evaluate next checkpoint', doneWhen: 'Evaluated', check: null, instruction: null, named: null}, Date.now());
    const race = label.includes('-race-');
    const winner = goals.list(root, true)[0].id;
    if (race) assert(new NeoMatterRepository(db).linkMatterGoal('speech-matter', winner, Date.now()));
    const once = label.includes('-once-');
    await button(once ? 'Just one run' : 'Draft for review').evaluate(node => { node.click(); node.click(); });
    if (closed) {
      await page.getByText('Could not verify this open matter. Nothing was sent.').waitFor();
      assert.equal(await editor.isVisible(), false);
      assert.equal(goals.list(root, true).length, count);
      evidence.closed = { refused:true, goalsCreated: 0 };
    } else if (race) {
      await page.locator(`[data-neo-goal-page="${winner}"] h3:focus`).first().waitFor();
      assert.equal(await editor.isVisible(), false);
      assert.equal(goals.list(root, true).length, count);
      await page.screenshot({path:join(run,'evidence/race.png'), animations:'disabled'});
      evidence.race = { openedExisting: true, goalsCreated: 0 };
    } else {
    if (progress) {
      await editor.getByText('Evaluate next checkpoint').waitFor({timeout: 3000});
      assert(await editor.getByRole('alert').isVisible());
      await page.screenshot({path:join(run,'evidence/progress.png'), animations:'disabled'});
      await button('Draft for review').click();
      evidence.changedWork = { reviewed: true };
    }
    await composer.waitFor();
    await page.waitForFunction(() => Array.from(document.querySelectorAll<HTMLTextAreaElement>('.neo-composer-dock textarea')).some(node => node.offsetWidth && node.value.includes('One run')));
    const text = await composer.inputValue();
    if (fromMatter) await page.locator('.neo-composer-dock').getByText('Improve recognition', {exact:true}).first().waitFor();
    if (label.includes('-cap-')) assert(text.includes('Step limit: 2'), text);
    assert.equal(text.startsWith('One task only:'), once);
    assert(text.includes('One run') && !text.includes('Two runs') && !text.includes('Discard me'), text);
    assert.equal(text.split(chat && !manual ? 'Keep training' : 'Improve recognition').length, 2);
    assert(!text.includes('{') && text.includes(chat && !manual ? 'word error rate falls below 5%' : 'Error below 5%') && text.includes('Evaluation dataset'));
    assert.equal(goals.list(root, true).length, count);
    evidence.preview = { goalsCreated: 0, drafts: 1 };
    }
  }
  evidence.passed = true;
} finally {
  await browser?.close();
  front?.stop(true);
  await transport.close();
  await app.cleanup();
  globalThis.fetch = network;
  writeFileSync(join(run, `evidence/${label}.json`), JSON.stringify(evidence, null, 2));
}
console.log(JSON.stringify(evidence));
