import { stat } from 'node:fs/promises';
import type { NeoCardPolicyRequest } from '../../pack-contract.ts';
import { runCodingGh } from './ledger-quota.ts';
import { codingApprovalUrl } from './pr-approved.ts';
import { z } from 'zod';

export const screenshotReason =
  'ui_screenshots_required: ask the worker for before and after screenshots. List existing absolute PNG or JPEG paths on the card or link screenshots in the PR body.';

export function missingScreenshots({
  card = '',
  purpose = '',
  body = '',
  files,
  labels,
}: {
  card?: string;
  purpose?: string;
  body?: string;
  files?: readonly string[] | null;
  labels?: readonly string[] | null;
}) {
  const wording = [card, purpose].join('\n');
  const ui =
    labels?.some((label) => /^ui$/i.test(label)) ||
    files?.some(
      (path) =>
        !/(?:^|\/)(__tests__|tests?)\/|\.(test|spec)\./i.test(path) &&
        /\.(tsx|jsx|vue|svelte|css|scss|storyboard)$/i.test(path)
    ) ||
    /\b(?:screenshots?|phone[ -](?:test(?:ing)?|qa)|test on (?:your |the )?(?:phone|iphone))\b|截图|截圖|手机测试|手機測試/iu.test(
      wording
    ) ||
    (/\bui\b|界面/iu.test(wording) &&
      /\b(review|look|check|test|approve|design|merge|inspect|preview)\b|看|审|審|测|測|验|驗/iu.test(
        wording
      ));
  if (!ui) return false;
  const links = body.replace(/<!--[\s\S]*?-->/g, '');
  if (
    /https?:\/\/[^\s<>"')]+\.(?:png|jpe?g)(?=[?#\s<>"')]|$)|https:\/\/github\.com\/user-attachments\/assets\/[\da-f-]{36}/i.test(
      links
    )
  )
    return false;
  return true;
}

export async function checkUiCard(
  proposal: Extract<NeoCardPolicyRequest, { kind: 'open' }>['proposal'],
  read: typeof runCodingGh = runCodingGh,
  watchedRepos: () => Promise<readonly string[]> = async () => []
) {
  if (proposal.archive || proposal.confirm) return null;
  const card = [
    proposal.text,
    proposal.document,
    ...Object.values(proposal.details ?? {}),
    ...(proposal.options ?? []),
  ].join('\n');
  const purpose = proposal.nonApprovalPurpose;
  const required = missingScreenshots({ card, purpose });
  const approval = proposal.intent?.pack === 'coding' && proposal.intent.kind === 'merge_approval';
  if (!required && !approval) return null;
  for (const match of card.matchAll(
    /(?:^|[\s(`"'<>:])(\/(?!\/)(?:(?!\s\/)[^\r\n`"<>])*?\.(?:png|jpe?g))(?=$|[\s)`"',.>])/gi
  )) {
    try {
      if ((await stat(match[1])).isFile()) return null;
    } catch {}
  }
  const urls = proposal.retireWhen?.pack === 'coding' && proposal.retireWhen.params.urls;
  const url =
    Array.isArray(urls) && urls.length === 1
      ? urls[0]
      : card
          .match(/https?:\/\/[\w.-]+\/[\w.-]+\/[\w.-]+\/pull\/\d+/gi)
          ?.find((link) => codingApprovalUrl(link));
  const target = codingApprovalUrl(url);
  if (typeof url !== 'string' || !target) return required ? screenshotReason : null;
  const result = await read(['gh', 'pr', 'view', url, '--json', 'body,files,labels'], 'graphql');
  if (!result.ok) {
    const repo = `${target.owner}/${target.repo}`.toLowerCase();
    if (!approval && !(await watchedRepos()).some((name) => name.toLowerCase() === repo))
      return 'ui_screenshot_pr_unreadable: could not verify screenshots on an untracked PR. List existing absolute PNG or JPEG paths on the card.';
    throw Object.assign(new Error(result.error), {
      retryable: result.retryable,
      retryAfterMs: result.retryAfterMs,
      rateLimited: result.rateLimited,
    });
  }
  const pr = z
    .object({
      body: z
        .string()
        .nullish()
        .transform((body) => body ?? ''),
      files: z.array(z.object({ path: z.string() })).optional(),
      labels: z.array(z.object({ name: z.string() })).optional(),
    })
    .parse(result.data);
  return missingScreenshots({
    card,
    purpose,
    body: pr.body,
    files: pr.files?.map((file) => file.path),
    labels: pr.labels?.map((label) => label.name),
  })
    ? screenshotReason
    : null;
}
