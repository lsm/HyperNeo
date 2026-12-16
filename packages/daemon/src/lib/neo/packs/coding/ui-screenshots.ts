import { stat } from 'node:fs/promises';
import type { NeoCardPolicyRequest } from '../../pack-contract.ts';
import { runCodingGh } from './ledger-quota.ts';
import { codingApprovalUrl } from './pr-approved.ts';
import { codingNamedPrKeys } from './turn-owner.ts';
import { z } from 'zod';

export const screenshotReason =
  'ui_screenshots_required: ask the worker for before and after screenshots. List existing absolute PNG or JPEG paths on the card or link screenshots in the PR body.';

const reviewRequest =
  /\b(?:review(?:s|ed|ing)?|look(?:ing)?|check(?:ing)?|test(?:s|ing)?|approv(?:e[ds]?|als?|ing)|design|merg(?:e|ing)|inspect(?:ion)?|preview|sign[ -]?off)\b|看|审|審|测|測|验|驗|批准/iu;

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
    (/\bui\b|界面/iu.test(wording) && reviewRequest.test(wording));
  return ui && !hasScreenshotLink(body);
}

function hasScreenshotLink(body: string) {
  const links = body.replace(/<!--[\s\S]*?-->/g, '');
  return /https?:\/\/[^\s<>"')]+\.(?:png|jpe?g)(?=[?#\s<>"')]|$)|https:\/\/github\.com\/user-attachments\/assets\/[\da-f-]{36}/i.test(
    links
  );
}

export async function checkUiCard(
  proposal: Extract<NeoCardPolicyRequest, { kind: 'open' }>['proposal'],
  read: typeof runCodingGh = runCodingGh,
  watchedRepos: () => Promise<readonly string[]> = async () => []
) {
  if (proposal.archive || proposal.confirm || proposal.designScope) return null;
  const card = [
    proposal.text,
    proposal.document,
    ...Object.values(proposal.details ?? {}),
    ...(proposal.options ?? []),
  ].join('\n');
  const purpose = proposal.nonApprovalPurpose;
  const required = missingScreenshots({ card, purpose });
  const approval = proposal.intent?.pack === 'coding' && proposal.intent.kind === 'merge_approval';
  if (!required && !approval && !reviewRequest.test([card, purpose].join('\n'))) return null;
  for (const match of card.matchAll(
    /(?:^|[\s(`"'<>:])(\/(?!\/)(?:(?!\s\/)[^\r\n`"<>])*?\.(?:png|jpe?g))(?=$|[\s)`"',.>])/gi
  )) {
    try {
      if ((await stat(match[1])).isFile()) return null;
    } catch {}
  }
  const check = proposal.retireWhen;
  const urls = new Set([
    ...(check?.pack === 'coding' ? codingNamedPrKeys({ check }) : []),
    ...(card.match(/https?:\/\/[\w.-]+\/[\w.-]+\/[\w.-]+\/pull\/\d+/gi) ?? []),
  ]);
  let watched: Set<string> | undefined;
  const tracks = async (repo: string) => {
    watched ??= new Set((await watchedRepos()).map((name) => name.toLowerCase()));
    return watched.has(repo.toLowerCase());
  };
  let needsEvidence = required;
  for (const url of urls) {
    const target = codingApprovalUrl(url);
    if (!target) continue;
    const repo = `${target.owner}/${target.repo}`;
    if (!required && !approval && !(await tracks(repo))) continue;
    const result = await read(['gh', 'pr', 'view', url, '--json', 'body,files,labels'], 'graphql');
    if (!result.ok) {
      if (!approval && !(await tracks(repo)))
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
    if (hasScreenshotLink(pr.body)) needsEvidence = false;
    else if (
      missingScreenshots({
        files: pr.files?.map((file) => file.path),
        labels: pr.labels?.map((label) => label.name),
      })
    )
      return screenshotReason;
  }
  return needsEvidence ? screenshotReason : null;
}
