import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { seedHistoricalAsk } from './accepted-ask-fixtures.ts';
import { openHumanCard } from '../../../packages/daemon/src/lib/neo/human-card.ts';
import { neoProposalCard } from '../../../packages/daemon/src/lib/neo/proposal-text.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

const [port, run] = process.argv.slice(2);
assert(port && port !== '8399' && run && process.env.HYPERNEO_DATA_DIR === join(run, 'data'));
const db = new Database(join(run, 'data/daemon.db'));
db.exec('PRAGMA busy_timeout = 10000');
const evidence: Record<string, unknown> = {};
type Card = { id: string; kind: string; state: string; text: string; cause?: string; answer: unknown; textCodes?: { code: string; params: Record<string, string> }[] };
type Question = { id: string; text: string; purpose: string | null; cardId: string | null; answer: string | null };

async function rpc<T>(name: string, input: unknown = {}) {
  const child = Bun.spawn(['bun', '.claude/skills/verify/rpc.ts', name, JSON.stringify(input)], {
    env: { ...process.env, VERIFY_PORT: port }, stdout: 'pipe', stderr: 'inherit',
  });
  const { reply } = JSON.parse(await new Response(child.stdout).text());
  assert.equal(await child.exited, 0);
  assert(!reply.error, JSON.stringify(reply));
  return reply as T;
}
async function until<T>(read: () => T | undefined | Promise<T | undefined>, message: string, ms = 150_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await Bun.sleep(1000);
  }
  throw new Error(message);
}
const questions = async (goalId: string) =>
  (await rpc<{ questions: Question[] }>('goal.state.get', { goalId })).questions;
const asked = (goalId: string, match: (question: Question) => boolean) =>
  until(async () => (await questions(goalId)).find((item) => item.cardId && match(item)), `no card for ${goalId}`);
const read = async (id: string) => {
  const { entry } = await rpc<{ entry: { questions: Card[] } }>('neo.matter.read', { questionId: id });
  return entry.questions.find((card) => card.id === id)!;
};

try {
  await rpc('rpc:models.list', { forceRefresh: true });
  const { sessionId } = await rpc<{ sessionId: string }>('neo.open');
  const planner = { provider: 'anthropic', model: 'sonnet', effort: 'low' };
  const target = { verb: 'start', adapter: 'hyperneo', ...planner, model: 'claude-opus-5-5' };
  const create = async (title: string, extra: Record<string, unknown> = {}) => {
    const result = await rpc<{ accepted: boolean; goal: { id: string } }>('goal.session.create', {
      ownerSessionId: sessionId, title, doneTest: 'Confirm the invoice was paid', planner,
      sink: { id: 'neo.todo', settings: { target } }, ...extra,
    });
    assert(result.accepted, JSON.stringify(result));
    return result.goal.id;
  };
  const ask = (title: string) =>
    seedHistoricalAsk(new NeoAskTodoRepository(db), sessionId, { title, request: title }).id;

  const undecided = await create('Undecided goal');
  const stored = await create('Undecided goal, stored before');
  const homeless = await create('Verify invoice handoff without an ask');
  const closedAsk = ask('Verify invoice handoff on a closed ask');
  const refused = await create('Verify invoice handoff on a closed ask', { askId: closedAsk });
  const asks = new NeoAskTodoRepository(db);
  asks.settleMatter(asks.getMatter(closedAsk)!, 'done', 'Closed by the fixture.', Date.now());
  const confirmed = await create('Verify invoice handoff', { askId: ask('Verify invoice handoff') });

  const proposalId = crypto.randomUUID();
  const plan = 'https://example.test/plan';
  openHumanCard(asks, proposalId, { sessionId }, {
    ...neoProposalCard('Carry out the plan', plan, null),
    kind: 'yesno', options: null, multiple: false, noLabel: null, yesLabel: null,
  }, Date.now());
  asks.matterProposals.writeMatterProposal({
    questionId: proposalId,
    draft: { projectId: null, goalId: null, title: 'Synthetic lanes', topic: null, request: 'Carry out the plan', sourcePlan: plan },
  });

  const cards = {
    undecided: await asked(undecided, () => true),
    stored: await asked(stored, () => true),
    noAsk: await asked(homeless, ({ id }) => id.startsWith('step-refused:')),
    refused: await asked(refused, ({ id }) => id.startsWith('step-refused:')),
    confirm: await asked(confirmed, ({ purpose }) => purpose === 'confirm'),
  };
  const id = (name: keyof typeof cards | 'proposal') => name === 'proposal' ? proposalId : cards[name].cardId!;
  db.prepare('UPDATE neo_questions SET cause = NULL, subject_json = NULL WHERE id = ?').run(id('stored'));
  const shown = Object.fromEntries(
    await Promise.all(Object.keys(cards).map(async (name) => [name, await read(id(name as keyof typeof cards))]))
  ) as Record<keyof typeof cards, Card>;
  evidence.cards = shown;
  const code = (name: keyof typeof cards) => shown[name].textCodes?.map((item) => item.code);
  assert.deepEqual(code('undecided'), ['question.goal.roundUndecided']);
  assert.equal(code('stored'), undefined);
  assert.deepEqual(code('noAsk'), ['question.goal.stepNoAsk']);
  assert.deepEqual(code('refused'), ['question.goal.stepAskClosed']);
  assert(shown.refused.text.includes('ask_settled'));
  assert.equal(shown.confirm.cause, 'goal-confirm');
  assert.equal(code('confirm'), undefined);

  if (process.env.VERIFY_BROWSER) {
    const { chromium } = createRequire(import.meta.url)('playwright');
    const browser = await chromium.launch({ headless: true, executablePath: process.env.VERIFY_BROWSER });
    try {
      const base = `http://127.0.0.1:${port}`;
      const name = 'Synthetic goal card browser';
      const pair = await rpc<{ code: string }>('device.pair.create', { kind: 'human', name });
      const pairing = await browser.newContext();
      const paired = await pairing.request.post(`${base}/pair`, { headers: { origin: base }, data: { code: pair.code, name } });
      assert.equal(paired.status(), 200);
      const storageState = await pairing.storageState();
      await pairing.close();
      const expected = {
        en: {
          undecided: 'Round 1 ended without a decision.', noAsk: 'this goal has no open matter for its steps. Approve a new one, or stop the goal.',
          refused: 'Step "Check the invoice" could not be arranged: the matter it belongs to is already closed.',
          proposal: `Source plan: ${plan}`, stored: 'Round 1 ended without a decision.',
          confirm: 'Can you confirm the invoice receipt?', press: 'Confirm', goals: 'Goals', nav: 'Work views',
        },
        'zh-Hans': {
          undecided: '第 1 轮结束了，但没有做出决定。', noAsk: '请批准一件新的，或停止这个目标。',
          refused: '步骤“Check the invoice”没能安排下去：它所属的事已经结束了。',
          proposal: `原计划：${plan}`, stored: 'Round 1 ended without a decision.',
          confirm: 'Can you confirm the invoice receipt?', press: '确定', goals: '目标', nav: '',
        },
      };
      const texts: Record<string, string> = {};
      evidence.texts = texts;
      for (const [language, words] of Object.entries(expected)) {
        await rpc('rpc:settings.global.update', { updates: { language } });
        for (const width of [1280, 390]) {
          const page = await browser.newPage({ storageState, viewport: { width, height: 1400 }, hasTouch: width === 390, locale: 'en-US' });
          await page.goto(`${base}/neo`);
          if (width === 390) await page.getByRole('button', { name: language === 'en' ? /^Your work/ : /^你的事/ }).click();
          const queue = page.locator('[data-human-queue]');
          for (const card of ['undecided', 'noAsk', 'refused', 'stored', 'confirm', 'proposal'] as const) {
            const row = queue.locator(`[data-ask-question="${id(card)}"]`);
            await row.getByText(words[card], { exact: false }).first().waitFor();
            texts[`${language}-${width}-${card}`] = await row.innerText();
            assert(!/ask_settled|sink/.test(texts[`${language}-${width}-${card}`]));
          }
          const press = queue.locator(`[data-ask-question="${id('confirm')}"]`).getByRole('button', { name: words.press, exact: true });
          assert(await press.isEnabled());
          await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity));
          await page.screenshot({ path: join(run, `evidence/goal-cards-${language}-${width}.png`), fullPage: true });
          if (language === 'zh-Hans' && width === 390) {
            await press.tap();
            await queue.locator(`[data-ask-question="${id('confirm')}"]`).waitFor({ state: 'detached' });
          }
          await page.close();
        }
      }
    } finally {
      await rpc('rpc:settings.global.update', { updates: { language: 'en' } });
      await browser.close();
    }
  } else await rpc('neo.question.answer', { questionId: id('confirm'), answer: 'yes' });

  await until(async () =>
    (await rpc<{ goal: { status: string } }>('goal.session.get', { ownerSessionId: sessionId, goalId: confirmed })).goal.status === 'completed' || undefined,
  'the confirmed goal never completed');

  for (const name of ['undecided', 'stored', 'refused', 'noAsk'] as const)
    await rpc('neo.question.answer', { questionId: id(name), answer: 'Try a smaller step.' });
  const goals = { undecided, stored, refused, noAsk: homeless, confirm: confirmed };
  const answers: Record<string, string | null> = {};
  for (const [name, goalId] of Object.entries(goals))
    answers[name] = await until(async () =>
      (await questions(goalId)).find((item) => item.id === cards[name as keyof typeof cards].id)?.answer ?? undefined,
    `${name} answer never reached its goal`);
  evidence.answers = answers;
  assert.deepEqual(answers, {
    undecided: 'Try a smaller step.', stored: 'Try a smaller step.', refused: 'Try a smaller step.',
    noAsk: 'Try a smaller step.', confirm: 'yes',
  });
  console.log(`PASS goal cards opened=5, coded=3, stored-before kept English=1, answers reached their goals=5, confirmed goal completed=1. ${run}/evidence/goal-cards-language.json`);
} finally {
  db.close();
  writeFileSync(join(run, 'evidence/goal-cards-language.json'), JSON.stringify(evidence, null, 2));
}
