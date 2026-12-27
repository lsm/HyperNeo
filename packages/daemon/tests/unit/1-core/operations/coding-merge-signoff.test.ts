import { checkUiCard } from '../../../../src/lib/neo/packs/coding/ui-screenshots.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectNeoCardActions } from '../../../../src/lib/neo/card-policy.ts';
import { signoffImages } from '../../../../src/lib/neo/packs/coding/merge-preview.ts';
import { describe, expect, test } from 'bun:test';
import type { NeoQuestion, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { CodingDaemonMergeFacts } from '../../../../src/lib/neo/packs/coding/daemon-merge-gates.ts';
import { codingMergeCardPolicy } from '../../../../src/lib/neo/packs/coding/merge-card.ts';
import {
  codingMergeNeedsOnlySignoff,
  mergeComparison,
  currentMergeSignoff,
  codingMergeSignoffId,
  codingMergeSigned,
  codingMergeSignoffCard,
  codingMergeSignoffHeldBack,
  codingMergeSignoffWaiting,
  planCodingMergeSignoff,
} from '../../../../src/lib/neo/packs/coding/merge-signoff.ts';
import { CODING_MERGE_SIGNOFF } from '../../../../src/lib/neo/packs/coding/merge-signoff-text.ts';
import { neoSystemCardPacks } from '../../../../src/lib/neo/packs/system-cards.ts';
import { neoSystemCardCodes } from '../../../../src/lib/neo/system-cards.ts';

const head = 'a'.repeat(40);
const url = 'https://github.com/o/r/pull/7';
const facts: Extract<CodingDaemonMergeFacts, { ok: true }> = {
  ok: true,
  head,
  state: 'OPEN',
  draft: false,
  mergeable: 'MERGEABLE',
  passingCommitStatus: true,
  requiredCi: { count: 1, head, green: true },
  threads: { head, unresolved: 0 },
  reviews: [{ login: 'bot', head, state: 'APPROVED' }],
  files: ['src/app.ts'],
  labels: ['human-merge'],
};
const policy = {
  mergeBy: 'daemon',
  mergePolicy: 'review_bot',
  reviewBot: 'bot',
  humanSignoff: ['label:human-merge'],
} as const;

describe('the coding merge sign-off card', () => {
  test('requires screenshots for Swift views but not stores or tests', () => {
    const held = (path: string) => mergeComparison(url, { ...facts, files: [path] }) === '';
    expect(held('App/Views/Home.swift')).toBe(true);
    expect(held('App/SettingsView.swift')).toBe(true);
    expect(held('App/Store/Settings.swift')).toBe(false);
    for (const file of [
      'Review.swift',
      'Overview.swift',
      'Preview.swift',
      'Review.kt',
      'Overview.java',
      'Fullscreen.kt',
    ])
      expect(held('Models/' + file)).toBe(false);
    expect(held('AppTests/Views/Home.swift')).toBe(false);
  });

  test('requires screenshots for Android views and visual resources', () => {
    const held = (file: string) =>
      mergeComparison(url, { ...facts, files: ['app/src/' + file] }) === '';
    for (const path of [
      'main/java/app/ui/Composer.kt',
      'main/kotlin/app/HomeScreen.kt',
      'main/java/app/MainActivity.java',
      'main/java/app/SearchFragment.kt',
      'main/res/layout-land/home.xml',
      'main/res/values-night/colors.xml',
      'main/res/drawable-xhdpi/icon.png',
      'main/res/values/strings.xml',
    ])
      expect(held(path)).toBe(true);
    for (const path of [
      'test/java/ui/HomeScreen.kt',
      'androidTest/java/ui/Composer.kt',
      'main/java/app/Store.kt',
      'main/res/raw/config.json',
    ])
      expect(held(path)).toBe(false);
  });

  test('keeps both sides when one label fills the preview limit', () => {
    const root = `https://github.com/o/r/blob/${head}`;
    for (const [first, last] of [
      ['Before', 'After'],
      ['After', 'Before'],
    ]) {
      const body = [...Array(7).fill(first), last]
        .map((label, index) => `[${label}](${root}/${index}.png)`)
        .join('\n');
      expect(!!mergeComparison(url, { ...facts, files: ['HomeView.swift'], body })).toBe(true);
      expect(signoffImages(url, body, 'comparison').map((image) => image.path)).toEqual([
        '0.png',
        '1.png',
        '2.png',
        '3.png',
        '4.png',
        '7.png',
      ]);
    }
  });

  test('accepts only the PR repository on an enterprise host', () => {
    const enterprise = url.replace('github.com', 'git.example.org');
    const body = `[Before](https://git.example.org/o/r/blob/${head}/old.png) [After](https://git.example.org/o/r/raw/${head}/new.png)`;
    expect(signoffImages(enterprise, body)).toHaveLength(2);
    expect(signoffImages(url, body)).toHaveLength(0);
  });

  test('ignores example links in Markdown code while keeping real previews', () => {
    const root = `https://github.com/o/r/blob/${head}`;
    const example = `[Before](${root}/sample.png)`;
    const body = [
      '````md',
      '```',
      example,
      '````',
      '~~~',
      example,
      '~~~',
      '``' + example + '``',
      '`' + example + '` [Before](' + root + '/old.png)',
      `[After](${root}/new.png)`,
    ].join('\n');
    expect(signoffImages(url, body).map((image) => image.path)).toEqual(['old.png', 'new.png']);
  });

  test('plain comparison links become preview inputs in table order', () => {
    const root = `https://github.com/o/r/blob/${head}`;
    const body = [
      '| Draft | Before | After |',
      '| --- | --- | --- |',
      `| One | [Before](${root}/old.png?raw=true) | [After](${root}/new.png?raw=true) |`,
      `| Two | [Before](${root}/old2.png?raw=true) | [After](${root}/new2.png?raw=true) |`,
    ].join('\n');
    expect(signoffImages(url, body, 'comparison')).toEqual([
      { sha: head, path: 'old.png', label: 'Before' },
      { sha: head, path: 'new.png', label: 'After' },
      { sha: head, path: 'old2.png', label: 'Before' },
      { sha: head, path: 'new2.png', label: 'After' },
    ]);
  });

  test('reads raw screenshots at a separate asset commit in table order', () => {
    const sha = 'b'.repeat(40);
    const root = `https://github.com/o/r/raw/${sha}`;
    const body = [
      '| Before | After |',
      '|---|---|',
      `| <img width="240" src="${root}/old.png"> | ![View](${root}/new.png) |`,
      `![Other](https://github.com/o/other/raw/${sha}/other.png)`,
      `<!-- ![Hidden](https://github.com/o/r/blob/${sha}/hidden.png) -->`,
    ].join('\n');
    expect(signoffImages(url, body)).toEqual([
      { sha, path: 'old.png', label: 'Before' },
      { sha, path: 'new.png', label: 'After' },
    ]);
  });

  test('holds UI sign-off until the PR links screenshots', () => {
    const ui = { ...facts, files: ['src/Panel.tsx'] };
    expect(!!mergeComparison(url, ui)).toBe(false);
    expect(!!mergeComparison(url, { ...ui, body: '![Panel](https://example.org/p.png)' })).toBe(
      false
    );
    const root = `https://github.com/o/r/blob/${head}`;
    const body = `[Before](${root}/old.png?raw=true) [After](${root}/new.png?raw=true)`;
    expect(!!mergeComparison(url, { ...ui, body })).toBe(true);
    expect(!!mergeComparison(url, { ...facts, labels: ['human-merge', 'ui'] })).toBe(false);
  });

  test('checks the final page of a large PR against the same revision', async () => {
    const files = Array.from({ length: 100 }, (_, i) => ({ path: `src/${i}.ts` }));
    const revision = { headRefOid: head, baseRefOid: 'b'.repeat(40) };
    const page = (nodes: typeof files, hasNextPage: boolean) => ({
      data: {
        repository: {
          pullRequest: {
            ...revision,
            files: {
              nodes,
              pageInfo: { hasNextPage, endCursor: hasNextPage ? 'next' : null },
            },
          },
        },
      },
    });
    const proposal = { kind: 'choice' as const, text: `Review ${url}` };
    const ask = (last: string) =>
      checkUiCard(
        proposal,
        async (args) => ({
          ok: true,
          data: args.includes('--paginate')
            ? [page(files, true), page([{ path: last }], false)]
            : { ...revision, files, changedFiles: 101 },
        }),
        async () => ['o/r']
      );
    expect(await ask('Panel.tsx')).toContain('ui_screenshots_required');
    expect(await ask('server.ts')).toBeNull();
    await expect(ask(files[0].path)).rejects.toThrow();
  });

  test('checks Kotlin content at the PR head outside named UI paths', async () => {
    const path = 'app/src/main/java/example/Greeting.kt';
    const ask = (text: string) =>
      checkUiCard(
        { kind: 'choice', text: `Review ${url}` },
        async (args) => {
          if (args.includes('view'))
            return { ok: true, data: { headRefOid: head, files: [{ path }] } };
          expect(args.join(' ')).toContain(`${head}:${path}`);
          return { ok: true, data: { data: { repository: { f0: { text, isTruncated: false } } } } };
        },
        async () => ['o/r']
      );
    expect(await ask('@Composable\nfun Greeting() {}')).toContain('ui_screenshots_required');
    expect(await ask('data class Greeting(val name: String)')).toBeNull();
  });

  test('checks linked views and labels even when review wording omits UI', async () => {
    const proposal = { kind: 'choice' as const, text: `Please review PR ${url}` };
    const ask = (data: unknown) =>
      checkUiCard(
        proposal,
        async () => ({ ok: true, data }),
        async () => ['O/R']
      );
    expect(await ask({ files: [{ path: 'Panel.tsx' }] })).toContain('ui_screenshots_required');
    expect(await ask({ labels: [{ name: 'ui' }] })).toContain('ui_screenshots_required');
    expect(await ask({ files: [{ path: 'server.ts' }] })).toBeNull();
  });

  test('ignores incidental external links while checking watched PRs', async () => {
    const external = 'https://github.com/other/project/pull/3';
    const ask = (text: string) =>
      checkUiCard(
        { kind: 'choice', text },
        async (args) => {
          expect(args).toContain(url);
          return { ok: true, data: { files: [{ path: 'Panel.tsx' }] } };
        },
        async () => ['o/r']
      );
    expect(await ask(`Review migration. Reference: ${external}`)).toBeNull();
    expect(await ask(`Review ${url}. Reference: ${external}`)).toContain('ui_screenshots_required');
  });

  test('opens a decision with a review option and a watched pull request reference', async () => {
    let reads = 0;
    const result = await checkUiCard(
      {
        kind: 'choice',
        text: 'When should we ask someone to review the UI?',
        document: `Context: the review for ${url} is complete.`,
        options: ['Decide now', 'Review after release'],
        retireWhen: { pack: 'coding', kind: 'pr_merged', params: { urls: [url] } },
      },
      async () => {
        reads++;
        return { ok: true, data: { files: [{ path: 'Panel.tsx' }] } };
      },
      async () => ['o/r']
    );
    expect(result).toBeNull();
    expect(reads).toBe(0);
  });

  test('ignores discarded wording on daemon-rendered scope choices', async () => {
    expect(await checkUiCard({ kind: 'choice', designScope: true, text: 'UI review' })).toBeNull();
  });

  test('stops reading references once the reviewed PR supplies evidence', async () => {
    const proposal = {
      kind: 'choice' as const,
      text: 'Review UI. Related: https://github.com/other/project/pull/3',
      retireWhen: { pack: 'coding', kind: 'pr_approved', params: { url } },
    };
    const result = await checkUiCard(proposal, async (args) => {
      expect(args).toContain(url);
      return { ok: true, data: { body: '![View](https://example.org/view.png)' } };
    });
    expect(result).toBeNull();
  });

  test('accepts evidence from the singular PR approval check', async () => {
    const proposal = {
      kind: 'choice' as const,
      text: 'Review UI',
      retireWhen: { pack: 'coding', kind: 'pr_approved', params: { url } },
    };
    expect(
      await checkUiCard(proposal, async (args) => {
        expect(args).toContain(url);
        return { ok: true, data: { body: '![View](https://example.org/view.png)' } };
      })
    ).toBeNull();
  });

  test('requires evidence for UI approval', async () => {
    expect(await checkUiCard({ kind: 'choice', text: 'UI approval' })).toContain(
      'ui_screenshots_required'
    );
  });

  test('requires evidence when a review uses conversational wording or separate UI context', async () => {
    for (const draft of [
      { text: 'Could you take a look at the UI?' },
      { text: 'When you have a moment, could you please have a look at the UI?' },
      { text: 'Hey, please review the UI' },
      { text: 'When you have time, review the UI' },
      { text: "I'd like you to review the UI" },
      { text: '\u754c\u9762\u6539\u597d\u4e86\uff0c\u8bf7\u5ba1\u9605' },
      { text: 'Please review the changes', document: 'The UI is updated.' },
    ]) {
      expect(await checkUiCard({ kind: 'choice', ...draft })).toContain('ui_screenshots_required');
    }
  });

  test('offers local evidence when an untracked PR cannot be read', async () => {
    const proposal = { kind: 'choice' as const, text: `Review the UI in ${url}` };
    const unreadable = async () => ({ ok: false as const, error: 'not found' });
    expect(await checkUiCard(proposal, unreadable)).toContain('ui_screenshot_pr_unreadable');
  });

  test('propagates GitHub read failures instead of requesting new screenshots', async () => {
    const proposal = { kind: 'choice' as const, text: `Phone QA ${url}` };
    await expect(
      checkUiCard(
        proposal,
        async () => ({
          ok: false,
          error: 'rate limited',
          retryable: true,
          retryAfterMs: 5000,
        }),
        async () => ['O/R']
      )
    ).rejects.toMatchObject({ message: 'rate limited', retryable: true, retryAfterMs: 5000 });
    await expect(checkUiCard(proposal, async () => ({ ok: true, data: null }))).rejects.toThrow();
  });

  test('checks UI files on merge approvals even when the PR body is null', async () => {
    const proposal = {
      kind: 'choice' as const,
      intent: { pack: 'coding', kind: 'merge_approval' },
      text: `Merge ${url}?`,
    };
    const ask = (path: string) =>
      checkUiCard(proposal, async () => ({ ok: true, data: { body: null, files: [{ path }] } }));
    expect(await ask('Panel.tsx')).toContain('ui_screenshots_required');
    expect(await ask('server.ts')).toBeNull();
  });

  test('reads screenshot links from the configured GitHub host for phone QA', async () => {
    const host = process.env.GH_HOST;
    process.env.GH_HOST = 'git.example.org';
    try {
      const pr = 'https://git.example.org/o/r/pull/7';
      const proposal = {
        kind: 'choice' as const,
        nonApprovalPurpose: 'Phone QA',
        text: `Check ${pr}`,
      };
      const ask = (body: string) =>
        checkUiCard(proposal, async (args) => {
          expect(args).toContain(pr);
          return { ok: true, data: { body } };
        });
      expect(await ask('No screenshots yet')).toContain('ui_screenshots_required');
      expect(await ask('![Panel](https://example.org/p.png)')).toBeNull();
    } finally {
      if (host === undefined) delete process.env.GH_HOST;
      else process.env.GH_HOST = host;
    }
  });

  test('requires a local screenshot for UI review and phone tests', async () => {
    const ask = (text: string) => checkUiCard({ kind: 'choice', text });
    const dir = mkdtempSync(join(tmpdir(), 'card-'));
    try {
      const path = join(dir, 'screen shot.jpeg');
      expect(await ask('Review the UI design?')).toContain('ui_screenshots_required');
      expect(await ask('Phone test: screen.png')).toContain('ui_screenshots_required');
      expect(await ask(`Phone test: ${path}`)).toContain('ui_screenshots_required');
      writeFileSync(path, '');
      expect(await ask(`Review /src/Panel.tsx — screenshot ${path}`)).toBeNull();
      expect(await ask(`Phone test: ${path}`)).toBeNull();
      expect(await ask('Review the migration?')).toBeNull();
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  test('opens only when human sign-off is the one gate left', () => {
    expect(codingMergeNeedsOnlySignoff(facts, policy)).toBe(true);
    expect(codingMergeNeedsOnlySignoff({ ...facts, labels: [] }, policy)).toBe(false);
    expect(
      codingMergeNeedsOnlySignoff(
        { ...facts, requiredCi: { count: 1, head, green: false } },
        policy
      )
    ).toBe(false);
    expect(codingMergeNeedsOnlySignoff(facts, { ...policy, mergePolicy: 'human' })).toBe(false);
    expect(codingMergeNeedsOnlySignoff({ ...facts, planConsent: false }, policy)).toBe(false);
  });

  test('is a one-button card bound to the pull request head', () => {
    const card = codingMergeSignoffCard(url, facts, { todoId: 't1' }, policy);
    expect(card).toMatchObject({
      kind: 'choice',
      options: ['Merge'],
      cause: CODING_MERGE_SIGNOFF,
      todoId: 't1',
      retireWhen: { pack: 'coding', kind: 'pr_merged', params: { urls: [url], head } },
    });
    expect(card.text).toContain('Review approved');
    expect(
      codingMergeSignoffCard(url, facts, { todoId: 't1' }, { mergePolicy: 'ci_only' }).text
    ).not.toContain('Review');
  });

  const codes = (card: object) =>
    neoSystemCardCodes({ todos: [], ...card } as unknown as NeoQuestion, [], neoSystemCardPacks);
  const optionCodes = [{ code: 'question.mergePress', params: {} }];

  test('reads in the human language from codes, with the pull request, head and check count', () => {
    const params = { url, head: 'a'.repeat(12), checks: '1' };
    expect(codes(codingMergeSignoffCard(url, facts, { todoId: 't1' }, policy))).toEqual({
      textCodes: [{ code: 'question.mergeSignoffReviewed', params }],
      optionCodes,
    });
    expect(
      codes(codingMergeSignoffCard(url, facts, { todoId: 't1' }, { mergePolicy: 'ci_only' }))
    ).toEqual({ textCodes: [{ code: 'question.mergeSignoff', params }], optionCodes });
  });

  test('keeps the exact English text, and a card stored before the table keeps its own', () => {
    const card = codingMergeSignoffCard(url, facts, { todoId: 't1' }, policy);
    expect(card.text).toBe(
      [
        `Merge ${url}?`,
        `- Required checks pass on head ${'a'.repeat(12)} (1).`,
        '- Review approved and every thread resolved.',
        '- Press Merge and the daemon merges this head. A new push replaces this question.',
      ].join('\n')
    );
    expect(codes({ ...card, subject: undefined })).toEqual({ optionCodes });
    const { reviewed: _reviewed, ...before } = card.subject.params;
    expect(codes({ ...card, subject: { params: before } })).toEqual({ optionCodes });
  });

  test('keeps a dismissed sign-off closed for that head without signing it', () => {
    const id = codingMergeSignoffId(url, head);
    const card = {
      id,
      cause: CODING_MERGE_SIGNOFF,
      state: 'retired',
      retiredReason: 'The human declined to answer: Cancelled',
      answer: null,
      answeredBy: null,
    } as NeoQuestion;
    const store = { getQuestion: (key: string) => (key === id ? card : null) };
    const current = currentMergeSignoff(store, url, head);
    expect(planCodingMergeSignoff(current.card, () => false)).toBe('held');
    expect(codingMergeSigned(current.card)).toBe(false);
    expect(currentMergeSignoff(store, url, 'b'.repeat(40)).card).toBeNull();
    card.retiredReason = 'The review or checks changed';
    expect(currentMergeSignoff(store, url, head).card).toBeNull();
  });

  test('counts as signed only when the human pressed Merge', () => {
    const card = {
      cause: CODING_MERGE_SIGNOFF,
      state: 'answered',
      answeredBy: 'button',
      answer: 'Merge',
    } as const;
    expect(codingMergeSigned(card)).toBe(true);
    expect(codingMergeSigned({ ...card, answeredBy: 'chat' })).toBe(false);
    expect(codingMergeSigned({ ...card, state: 'retired' })).toBe(false);
    expect(codingMergeSigned(null)).toBe(false);
  });

  test('a card that is neither open nor signed no longer holds the merge silently', () => {
    const card = { cause: CODING_MERGE_SIGNOFF, answer: null, answeredBy: null } as const;
    expect(codingMergeSignoffWaiting({ ...card, state: 'open' })).toBe(true);
    expect(
      codingMergeSignoffWaiting({
        ...card,
        state: 'answered',
        answeredBy: 'button',
        answer: 'Merge',
      })
    ).toBe(true);
    expect(
      codingMergeSignoffWaiting({ ...card, state: 'answered', answeredBy: 'chat', answer: 'ok' })
    ).toBe(false);
    expect(codingMergeSignoffWaiting({ ...card, state: 'retired' })).toBe(false);
  });

  const tracking = (signoffCard: boolean, current = head) => ({
    mergeCardReceipts: () => [{ askId: 'a1', todoId: 't1' }],
    hasMergeCardTracking: () => true,
    hasMergeSignoffCard: () => signoffCard,
    stageFacts: { readHead: () => ({ head: current }) },
  });

  test("refuses Neo's own approval card when the daemon already opened one", () => {
    const request = {
      kind: 'open',
      proposal: {
        kind: 'choice',
        buttonOnly: true,
        intent: { pack: 'coding', kind: 'merge_approval' },
        retireWhen: { pack: 'coding', kind: 'pr_merged', params: { urls: [url], head } },
      },
    } as const;
    const policyFor = (open: boolean) =>
      codingMergeCardPolicy(
        tracking(open) as unknown as Parameters<typeof codingMergeCardPolicy>[0],
        request
      );
    expect(policyFor(true)).toMatchObject({
      kind: 'reject',
      reason: expect.stringContaining('merge_signoff_is_daemon_owned'),
    });
    expect(policyFor(false)).toEqual({ kind: 'scope', askId: 'a1', todoId: 't1' });
  });

  test('checks for a new UI label before recording a text-only approval', async () => {
    const track = tracking(true) as unknown as Parameters<typeof codingMergeCardPolicy>[0];
    const question = {
      ...codingMergeSignoffCard(url, facts, { todoId: 't1' }, policy),
      id: 'q',
      askId: 'a1',
      state: 'open',
    } as unknown as NeoQuestion;
    let ui: boolean | null = false;
    const check = codingMergeCardPolicy(track, { kind: 'answer', question }, async () => ui);
    expect(check?.kind).toBe('verify');
    if (check?.kind !== 'verify') throw new Error('Missing live check');
    expect(await check.verify()).toBeNull();
    ui = true;
    expect(await check.verify()).toMatchObject({ kind: 'reject', retire: true });
    ui = null;
    expect(await check.verify()).toMatchObject({ kind: 'reject' });
  });

  test('retires legacy Merge cards before an incomplete preview can be approved', () => {
    const track = tracking(true) as unknown as Parameters<typeof codingMergeCardPolicy>[0];
    const draft = codingMergeSignoffCard(url, facts, { todoId: 't1' }, policy);
    const legacy = {
      ...draft,
      id: 'q',
      askId: 'a1',
      state: 'open',
      retireWhen: { ...draft.retireWhen, params: { urls: [url], head } },
    } as unknown as NeoQuestion;
    const before = {
      daemonId: 'd',
      artifactId: 'b',
      title: 'Before — old.png',
      kind: 'image' as const,
      byteLength: 11,
    };
    for (const kind of ['sweep', 'answer'] as const) {
      for (const artifacts of [[], [before]]) {
        expect(
          codingMergeCardPolicy(track, { kind, question: { ...legacy, artifacts } })
        ).toMatchObject({ kind: 'reject', retire: true });
      }
    }
  });

  test('Neo may withdraw the sign-off card but not a plan sign-off', () => {
    const question = {
      ...codingMergeSignoffCard(url, facts, { todoId: 't1' }, policy),
      id: 'q',
      askId: 'a1',
      state: 'open',
    } as unknown as NeoQuestion;
    const track = tracking(true) as unknown as Parameters<typeof codingMergeCardPolicy>[0];
    expect(codingMergeCardPolicy(track, { kind: 'withdraw', question })).toEqual({
      kind: 'withdraw',
    });
    expect(
      codingMergeCardPolicy(track, {
        kind: 'withdraw',
        question: { ...question, cause: 'plan-signoff' },
      })
    ).toBeNull();
    expect(projectNeoCardActions(question).discardAction).toBe(true);
  });

  test('holds the card back while the step waits or already asks about the pull request', () => {
    type Step = Pick<NeoTodo, 'id' | 'state' | 'blockedBy' | 'wait'>;
    const doing = { id: 't1', state: 'doing' } as Step;
    type Card = Pick<NeoQuestion, 'cause' | 'state' | 'todoId' | 'todos' | 'retireWhen'>;
    const card = { state: 'open', todos: [] as string[] } as Card;
    expect(codingMergeSignoffHeldBack(url, [doing], [])).toBe(false);
    expect(
      codingMergeSignoffHeldBack(
        url,
        [{ ...doing, state: 'blocked', blockedBy: 'waiting' } as Step],
        []
      )
    ).toBe(true);
    expect(codingMergeSignoffHeldBack(url, [{ ...doing, wait: { since: 1 } } as Step], [])).toBe(
      true
    );
    const ownMerge = {
      ...doing,
      state: 'blocked',
      blockedBy: 'waiting',
      wait: { since: 1, until: { pack: 'coding', kind: 'pr_merged', params: { urls: [url] } } },
    } as Step;
    expect(codingMergeSignoffHeldBack(url, [ownMerge], [])).toBe(false);
    expect(codingMergeSignoffHeldBack(url, [{ ...ownMerge, blockedBy: 'held' } as Step], [])).toBe(
      true
    );
    for (const [kind, urls] of [
      ['pr_merged', [`${url}0`]],
      ['pr_merged', [url, `${url}0`]],
      ['pr_merged', []],
      ['checks_passing', [url]],
    ] as const)
      expect(
        codingMergeSignoffHeldBack(
          url,
          [
            {
              ...ownMerge,
              wait: { since: 1, until: { pack: 'coding', kind, params: { urls } } },
            } as Step,
          ],
          []
        )
      ).toBe(true);
    expect(codingMergeSignoffHeldBack(url, [doing], [{ ...card, todoId: 't1' } as Card])).toBe(
      true
    );
    expect(
      codingMergeSignoffHeldBack(
        url,
        [doing],
        [
          {
            ...card,
            retireWhen: { pack: 'coding', kind: 'pr_merged', params: { urls: [url] } },
          } as Card,
        ]
      )
    ).toBe(true);
    expect(
      codingMergeSignoffHeldBack(
        url,
        [doing],
        [{ ...card, state: 'answered', todoId: 't1' } as Card]
      )
    ).toBe(false);
    const previous = codingMergeSignoffCard(
      url,
      { ...facts, head: 'b'.repeat(40) },
      { todoId: 't1' },
      policy
    );
    expect(
      codingMergeSignoffHeldBack(
        url,
        [doing],
        [{ ...previous, state: 'open', todoId: 't1', todos: [] } as Card]
      )
    ).toBe(false);
  });

  test('an answered card without a valid signature keeps the merge on hold', () => {
    const card = codingMergeSignoffCard(url, facts, { todoId: 'todo' }, policy);
    const existing = { ...card, state: 'answered' as const, answeredBy: null, answer: null };
    let asked = false;
    const heldBack = () => {
      asked = true;
      return false;
    };
    expect(planCodingMergeSignoff(existing, heldBack)).toBe('held');
    expect(planCodingMergeSignoff({ ...existing, state: 'open' }, heldBack)).toBe('waiting');
    expect(asked).toBe(false);
    expect(planCodingMergeSignoff(null, heldBack)).toBe('open');
    expect(planCodingMergeSignoff(null, () => true)).toBe('held');
  });

  test('a new head retires the card', () => {
    const question = {
      ...codingMergeSignoffCard(url, facts, { todoId: 't1' }, policy),
      id: 'q',
      askId: 'a1',
      state: 'open',
    } as unknown as NeoQuestion;
    expect(
      codingMergeCardPolicy(
        tracking(true, 'b'.repeat(40)) as unknown as Parameters<typeof codingMergeCardPolicy>[0],
        { kind: 'sweep', question }
      )
    ).toMatchObject({ kind: 'reject', retire: true });
  });
});

test('the sign-off document keeps changes and verification without screenshot markup', () => {
  const body = [
    '- Fix [the layout](https://example.org/issue).',
    'Verified: Checked [both themes](https://example.org/run).',
    '| Before | After |',
    '|---|---|',
    `| <img src="https://github.com/o/r/blob/${head}/old.png?raw=true"> | ![After](https://github.com/o/r/blob/${head}/new.png) |`,
    '[More paths](https://github.com/o/r/tree/assets) · [other.png](other.png)',
    'Agent: example',
  ].join('\n');
  expect(codingMergeSignoffCard(url, { ...facts, body }, { todoId: 't' }, policy).document).toBe(
    'Fix the layout.\nVerified: Checked both themes.'
  );
});

test('sign-off images preserve comparison headings and use only the PR repository', () => {
  const sha = 'b'.repeat(40);
  const root = `https://github.com/o/r/blob/${sha}`;
  const body = [
    '| Before | After |',
    '|---|---|',
    `| <img width="200" src='${root}/old%20view.png?raw=true'> | ![New](${root}/new.png) |`,
    `![Repeat](${root}/new.png) ![Other](https://github.com/o/other/blob/${sha}/other.png)`,
    `![Bad](${root}/%zz.png) ![Text](${root}/notes.md)`,
  ].join('\n');
  expect(signoffImages(url, body)).toEqual([
    { sha, path: 'old view.png', label: 'Before' },
    { sha, path: 'new.png', label: 'After' },
  ]);
});
