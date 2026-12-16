import { statSync } from 'node:fs';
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
  for (const match of card.matchAll(
    /(?:^|[\s(`"'<>:])(\/(?!\/)[^\r\n`"<>]*?\.(?:png|jpe?g))(?=$|[\s)`"',.>])/gi
  )) {
    try {
      if (statSync(match[1], { throwIfNoEntry: false })?.isFile()) return false;
    } catch {}
  }
  return true;
}

export async function checkUiCard(
  proposal: Extract<NeoCardPolicyRequest, { kind: 'open' }>['proposal']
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
  const urls = proposal.retireWhen?.pack === 'coding' && proposal.retireWhen.params.urls;
  const url =
    Array.isArray(urls) && urls.length === 1
      ? urls[0]
      : card.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/i)?.[0];
  if (typeof url !== 'string' || !codingApprovalUrl(url)) return required ? screenshotReason : null;
  const result = await runCodingGh(
    ['gh', 'pr', 'view', url, '--json', 'body,files,labels'],
    'graphql'
  );
  const pr = z
    .object({
      body: z.string(),
      files: z.array(z.object({ path: z.string() })).optional(),
      labels: z.array(z.object({ name: z.string() })).optional(),
    })
    .safeParse(result.ok ? result.data : null);
  if (!pr.success) return required ? screenshotReason : null;
  return missingScreenshots({
    card,
    purpose,
    body: pr.data.body,
    files: pr.data.files?.map((file) => file.path),
    labels: pr.data.labels?.map((label) => label.name),
  })
    ? screenshotReason
    : null;
}
