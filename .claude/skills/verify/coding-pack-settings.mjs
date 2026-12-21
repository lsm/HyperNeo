import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const [port, run] = process.argv.slice(2);
assert(port && run && port !== '8399');
const log = readFileSync(`${run}/daemon.log`, 'utf8');
assert(log.includes('HyperNeo Test Server') && log.includes(`Database: ${run}/`));
function rpc(name, input = {}) {
  const result = JSON.parse(execFileSync('bun', ['.claude/skills/verify/rpc.ts', name, JSON.stringify(input)], {
    env: { ...process.env, VERIFY_PORT: port }, encoding: 'utf8',
  })).reply;
  assert(!result.error, JSON.stringify(result));
  return result;
}
const global = { kind: 'global', key: '' };
const repo = { kind: 'repo', key: 'acme/app' };
const set = (scope, key, value) => assert.equal(rpc('pack.preferences.set', { pack: 'coding', scope, key, value }).ok, true);
const get = (scope, key) => rpc('pack.preferences.get', { pack: 'coding', scope, key }).preference;
const list = () => rpc('pack.preferences.list', { pack: 'coding' }).preferences;
set(global, 'mergePolicy', 'review_bot');
set(global, 'reviewBot', 'synthetic-bot');
set(repo, 'humanSignoff', []);
const seeded = list();
const evidence = { head: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), seeded, observations: [] };
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ headless: true, ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}) });
let page;
try {
  page = await browser.newPage({ viewport: { width: 1280, height: 1000 }, locale: 'en-US' });
  const pair = JSON.parse(execFileSync('bun', ['packages/cli/main.ts', 'pair', '--name', 'Synthetic settings browser'], {
    env: { HOME: `${run}/home`, PATH: process.env.PATH, TMPDIR: run, NODE_ENV: 'test', HYPERNEO_DATA_DIR: `${run}/data`, HYPERNEO_SESSION_DOOR: `${run}/data/session-door.sock` }, encoding: 'utf8',
  }));
  const paired = await page.request.post(`http://127.0.0.1:${port}/pair`, { headers: { origin: `http://127.0.0.1:${port}` }, data: { code: pair.code, name: 'Synthetic settings browser' } });
  assert.equal(paired.status(), 200);
  assert(!('credential' in await paired.json()), 'Browser pairing uses an HttpOnly cookie');
  await page.goto(`http://127.0.0.1:${port}/settings`);
  const sidebar = page.getByRole('navigation', { name: 'Settings sections' });
  await sidebar.getByRole('button', { name: 'Neo', exact: true }).click();
  assert(page.url().endsWith('/settings?tab=neo'), page.url());
  const delegation = page.getByRole('region', { name: 'What Neo may do for you', exact: true });
  await delegation.getByRole('combobox', { name: 'Who signs in?', exact: true }).waitFor();
  const delegationList = () => rpc('pack.preferences.list', { pack: 'delegation' }).preferences;
  assert.deepEqual(delegationList(), []);
  assert.equal(await delegation.getByRole('combobox').count(), 6);
  const payment = delegation.getByRole('combobox', { name: 'Who completes payments?', exact: true });
  assert.equal(await payment.inputValue(), '');
  assert.match(await payment.locator('option:checked').innerText(), /^Default: /);
  assert(!(await delegation.innerText()).includes('Unanswered'), 'Delegation still says Unanswered');
  await payment.selectOption('fillStop');
  await delegation.getByText('Saved', { exact: true }).waitFor();
  assert.deepEqual(delegationList().map(({ scope, key, value, setBy }) => ({ scope, key, value, setBy })), [{ scope: global, key: 'payment', value: 'fillStop', setBy: 'human' }]);
  await page.reload();
  await page.waitForFunction(() => document.querySelector('select[aria-label="Who completes payments?"]')?.value === 'fillStop');
  evidence.delegationSaved = delegationList();
  await delegation.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${run}/evidence/delegation-settings-1280.png`, fullPage: true, animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  await delegation.scrollIntoViewIfNeeded();
  assert.deepEqual(await delegation.evaluate(element => [...element.querySelectorAll('select')].filter(child => { const box = child.getBoundingClientRect(); return box.x < 0 || box.right > innerWidth + 1; }).map(child => child.getAttribute('aria-label'))), []);
  await page.screenshot({ path: `${run}/evidence/delegation-settings-390.png`, fullPage: true, animations: 'disabled' });
  rpc('rpc:settings.global.update', { updates: { language: 'zh-Hans' } });
  await page.reload();
  const chinese = page.getByRole('region', { name: 'Neo 可以替你做什么', exact: true });
  await chinese.getByRole('combobox', { name: '需要我操作时用什么设备？', exact: true }).waitFor();
  assert.equal(await chinese.getByRole('option', { name: '只发到我的手机', exact: true }).count(), 1);
  await chinese.scrollIntoViewIfNeeded();
  evidence.delegationBilingualMobile = true;
  await page.screenshot({ path: `${run}/evidence/delegation-settings-zh-390.png`, fullPage: true, animations: 'disabled' });
  rpc('rpc:settings.global.update', { updates: { language: 'en' } });
  await page.reload();
  await page.setViewportSize({ width: 1280, height: 1000 });
  await sidebar.getByRole('button', { name: 'Capabilities', exact: true }).click();
  await page.getByRole('button', { name: 'Coding pack', exact: true }).click();
  assert.equal(await page.getByRole('region', { name: 'What Neo may do for you', exact: true }).count(), 0);
  const section = page.getByRole('region', { name: 'Coding pack settings', exact: true });
  const state = (label) => section.getByRole('group', { name: label, exact: true }).locator('[data-state]');
  const merge = section.getByRole('combobox', { name: 'Merge policy', exact: true });
  const scopeTo = async (name) => {
    await section.getByRole('combobox', { name: 'Repository', exact: true }).fill(name);
    await section.getByText(`Editing: ${name || 'pack global'}`, { exact: true }).waitFor();
  };
  const states = async () => Object.fromEntries(await Promise.all(['Merge policy', 'Human sign-off paths or labels'].map(async (label) => [label, await state(label).innerText()])));

  await state('Merge policy').getByText('Saved for pack global').waitFor();
  assert.equal(await merge.inputValue(), 'review_bot');
  assert.equal(await section.getByRole('textbox', { name: 'Review bot', exact: true }).inputValue(), 'synthetic-bot');
  assert.equal(await state('Human sign-off paths or labels').innerText(), 'Not set (default)');
  assert.equal(await section.getByRole('button', { name: /reset|delete|inherit/i }).count(), 0);
  assert.equal(await section.getByRole('button', { name: /^Save/ }).count(), 0, 'Coding pack still shows Save buttons');
  evidence.globalView = await states();
  const watchBox = section.getByRole('textbox', { name: 'Watched repositories', exact: true });
  const saveWatches = () => watchBox.blur();
  await page.screenshot({ path: `${run}/evidence/coding-watch-initial.png`, animations: 'disabled' });
  assert.equal(await watchBox.count(), 1, 'Coding settings must expose the instance watch list');
  assert.equal(await watchBox.inputValue(), '');
  assert.deepEqual(get(global, 'watchedRepos').value, []);
  assert.deepEqual(list(), seeded);
  evidence.emptyByDefault = true;


  await scopeTo('acme/app');
  assert.deepEqual(await states(), { 'Merge policy': 'Inherited from pack global', 'Human sign-off paths or labels': 'Saved for acme/app' });
  await section.getByText('No extra human sign-off paths or labels', { exact: true }).waitFor();
  await scopeTo('other/repo');
  assert.deepEqual(await states(), { 'Merge policy': 'Inherited from pack global', 'Human sign-off paths or labels': 'Not set (default)' });
  assert.deepEqual(list(), seeded);
  evidence.openingWritesNothing = true;
  const draftRepo = { kind: 'repo', key: 'draft/repo' };
  const signoffBox = section.getByRole('textbox', { name: 'Human sign-off paths or labels', exact: true });
  await scopeTo('draft/repo');
  await signoffBox.fill('docs/**');
  await scopeTo('acme/app');
  for (let tries = 0; tries < 50 && !get(draftRepo, 'humanSignoff'); tries += 1) await page.waitForTimeout(100);
  assert.deepEqual(get(draftRepo, 'humanSignoff').value, ['docs/**']);
  assert.equal(get(repo, 'humanSignoff').value.length, 0);
  assert.equal(await signoffBox.inputValue(), '');
  await scopeTo('draft/repo');
  assert.equal(await state('Human sign-off paths or labels').innerText(), 'Saved for draft/repo');
  assert.equal(await signoffBox.inputValue(), 'docs/**');
  evidence.leavingFieldSavesToItsOwnScope = true;

  await scopeTo('');
  await section.getByRole('textbox', { name: 'Review bot', exact: true }).fill('not a login!');
  await section.getByRole('textbox', { name: 'Review bot', exact: true }).press('Enter');
  await section.getByRole('group', { name: 'Review bot', exact: true }).getByText('Not saved', { exact: true }).waitFor();
  evidence.refusal = await section.getByRole('alert').innerText();
  assert.equal(evidence.refusal, 'Unknown setting, invalid scope or invalid value.');
  assert.equal(get(global, 'reviewBot').value, 'synthetic-bot');

  await signoffBox.fill('x');
  await signoffBox.fill('');
  await signoffBox.blur();
  await state('Human sign-off paths or labels').getByText('Saved for pack global').waitFor();
  assert.deepEqual(get(global, 'humanSignoff'), { ...get(global, 'humanSignoff'), scope: global, value: [], setBy: 'human' });
  await scopeTo('other/repo');
  assert.equal(await state('Human sign-off paths or labels').innerText(), 'Inherited from pack global');
  evidence.explicitEmptyGlobal = true;

  await scopeTo('acme/app');
  await merge.selectOption('ci_only');
  await state('Merge policy').getByText('Saved for acme/app').waitFor();
  assert.equal(get(repo, 'mergePolicy').value, 'ci_only');
  assert.equal(get(global, 'mergePolicy').value, 'review_bot');
  assert.equal(await section.getByRole('group', { name: 'Review bot', exact: true }).count(), 0);
  evidence.repoSaveReadback = { repo: get(repo, 'mergePolicy'), global: get(global, 'mergePolicy') };

  const ciWait = section.getByRole('spinbutton', { name: 'Waiting for CI (minutes)', exact: true });
  assert.equal(await section.getByRole('spinbutton').count(), 6);
  assert.equal(await ciWait.inputValue(), '45');
  assert.equal(await state('Waiting for CI (minutes)').innerText(), 'Default');
  await ciWait.fill('90');
  await ciWait.press('Enter');
  await state('Waiting for CI (minutes)').getByText('Saved for acme/app').waitFor();
  assert.equal(get(repo, 'wait.ci').value, 90);
  assert.equal(get(global, 'wait.ci'), null);
  const humanWait = section.getByRole('spinbutton', { name: 'Waiting for human review or sign-off (hours)', exact: true });
  assert.equal(await humanWait.inputValue(), '24');
  await humanWait.fill('721');
  assert.equal(await state('Waiting for human review or sign-off (hours)').innerText(), 'Enter a whole number from 1 to 720');
  await humanWait.press('Enter');
  assert.equal(get(repo, 'wait.human'), null);
  await scopeTo('');
  await humanWait.fill('72');
  await humanWait.press('Enter');
  await state('Waiting for human review or sign-off (hours)').getByText('Saved for pack global').waitFor();
  assert.equal(get(global, 'wait.human').value, 72);
  assert.equal(await ciWait.inputValue(), '45');
  for (const language of ['en', 'zh-Hans'])
    for (const theme of ['light', 'dark'])
      for (const width of [1280, 390]) {
        rpc('rpc:settings.global.update', { updates: { language } });
        await page.setViewportSize({ width, height: 1600 });
        await page.evaluate((value) => localStorage.setItem('theme', value), theme);
        await page.goto(`http://127.0.0.1:${port}/settings?tab=coding-pack`);
        const zh = language === 'zh-Hans';
        await section.getByRole('combobox', { name: zh ? '仓库' : 'Repository', exact: true }).fill('acme/app');
        const heading = section.getByRole('heading', { name: zh ? '拉取请求等待时限' : 'Pull request time limits', exact: true });
        await heading.waitFor();
        const ci = zh ? '等待 CI（分钟）' : 'Waiting for CI (minutes)';
        const human = zh ? '等待人工审查或批准（小时）' : 'Waiting for human review or sign-off (hours)';
        assert.equal(await state(ci).innerText(), zh ? '已保存：acme/app' : 'Saved for acme/app');
        assert.equal(await state(human).innerText(), zh ? '沿用全局设置' : 'Inherited from pack global');
        assert.equal(await section.getByRole('spinbutton', { name: ci, exact: true }).inputValue(), '90');
        assert.equal(await section.getByRole('spinbutton', { name: human, exact: true }).inputValue(), '72');
        const outside = await section.evaluate((element) => [...element.querySelectorAll('input,button')].filter((child) => { const box = child.getBoundingClientRect(); return box.x < 0 || box.right > innerWidth + 1; }).length);
        assert.equal(outside, 0);
        await heading.scrollIntoViewIfNeeded();
        await page.screenshot({ path: `${run}/evidence/coding-wait-limits-${zh ? 'zh' : 'en'}-${theme}-${width}.png`, animations: 'disabled' });
      }
  evidence.waitLimitsSaved = { repo: get(repo, 'wait.ci'), global: get(global, 'wait.human') };
  rpc('rpc:settings.global.update', { updates: { language: 'en' } });
  await page.evaluate(() => localStorage.removeItem('theme'));
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto(`http://127.0.0.1:${port}/settings?tab=coding-pack`);
  await scopeTo('acme/app');
  await state('Merge policy').getByText('Saved for acme/app').waitFor();

  await watchBox.fill('ACME/APP\nother/repo\nacme/app');
  await saveWatches();
  await page.waitForFunction(() => document.querySelector('textarea[aria-label="Watched repositories"]')?.value === 'acme/app\nother/repo');
  assert.deepEqual(get(global, 'watchedRepos').value, ['acme/app', 'other/repo']);
  assert.equal(get(global, 'watchedRepos').setBy, 'human');
  assert.equal(get(repo, 'mergePolicy').value, 'ci_only');
  evidence.watchListSavedAtInstanceScope = true;
  await watchBox.fill('not a repository');
  await saveWatches();
  await section.getByRole('alert').waitFor();
  assert.deepEqual(get(global, 'watchedRepos').value, ['acme/app', 'other/repo']);
  evidence.invalidWatchRefused = true;

  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto(`http://127.0.0.1:${port}/settings?tab=coding-pack`);
    await scopeTo('acme/app');
    await state('Merge policy').getByText('Saved for acme/app').waitFor();
    assert.equal(await watchBox.inputValue(), 'acme/app\nother/repo');
    const overflow = await section.evaluate((element) => [...element.querySelectorAll('input,select,textarea,button')].filter((child) => { const rect = child.getBoundingClientRect(); return rect.x < 0 || rect.right > innerWidth + 1; }).map((child) => child.outerHTML.slice(0, 120)));
    assert.deepEqual(overflow, []);
    await page.screenshot({ path: `${run}/evidence/coding-pack-settings-${width}.png`, animations: 'disabled' });
    evidence.observations.push({ width, states: await states(), controlsFit: true });
  }
  execFileSync('sqlite3', [`${run}/data/daemon.db`, `
    INSERT INTO neo_concerns (id,title,summary,context,revision,created_at,updated_at)
      VALUES ('watch-forget','Synthetic watch project','','',1,1,1);
    INSERT INTO neo_project_workspaces (alias,project_id)
      VALUES ('repository:github.com/acme/app','watch-forget');
  `]);
  await watchBox.fill('acme/app\nother/repo\nnew/repo');
  assert.equal(rpc('neo.project.forget', { projectId: 'watch-forget' }).ok, true);
  assert.deepEqual(get(global, 'watchedRepos').value, ['other/repo']);
  await saveWatches();
  try {
    await section.getByRole('alert').waitFor({ timeout: 5000 });
  } finally {
    evidence.afterStaleSave = get(global, 'watchedRepos').value;
    await page.screenshot({ path: `${run}/evidence/coding-watch-stale-save.png`, animations: 'disabled' });
  }
  assert.equal(await section.getByRole('alert').innerText(), 'Watched repositories changed elsewhere. Review the refreshed list and save again.');
  assert.deepEqual(evidence.afterStaleSave, ['other/repo']);
  assert.equal(await watchBox.inputValue(), 'other/repo');
  evidence.staleSaveRefused = true;
  await watchBox.fill('');
  await saveWatches();
  await section.getByText('No repositories watched.', { exact: true }).waitFor();
  assert.deepEqual(get(global, 'watchedRepos').value, []);
  await page.reload();
  await state('Merge policy').getByText('Saved for pack global').waitFor();
  assert.equal(await watchBox.inputValue(), '');
  assert.deepEqual(get(global, 'watchedRepos').value, []);
  evidence.emptyWatchListSurvivesReload = true;
  evidence.final = list();
  console.log('PASS: Neo-page delegation settings save/readback/reload and bilingual phone controls pass. Coding settings starts with no watches, saves/removes instance watches with readback and reload, refuses invalid values, preserves repository policies and fits at 1280/390 px.');
} finally {
  if (page) {
    evidence.pageUrl = page.url();
    evidence.pageText = (await page.locator('body').innerText().catch(() => '')).slice(0, 3000);
    await page.screenshot({ path: `${run}/evidence/settings-final.png`, fullPage: true }).catch(() => {});
  }
  writeFileSync(`${run}/evidence/coding-pack-settings.json`, JSON.stringify(evidence, null, 2));
  await browser.close();
}
