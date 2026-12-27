import type { ParsedPrUrl } from '../../../github/parse-pr-url.ts';
import { codingPrFileArgs, CodingPrFilePages, codingPrFilePagesMatch } from './pr-files.ts';
import { stat } from 'node:fs/promises';
import type { NeoCardPolicyRequest } from '../../pack-contract.ts';
import { runCodingGh } from './ledger-quota.ts';
import { codingApprovalUrl } from './pr-approved.ts';
import { codingNamedPrKeys } from './turn-owner.ts';
import { z } from 'zod';

export const signoffScreenshotReason =
  'ui_screenshots_required: ask the worker to link before and after screenshots in the PR body so the daemon can open the sign-off card.';

const screenshotReason =
  'ui_screenshots_required: ask the worker for before and after screenshots. List existing absolute PNG or JPEG paths on the card or link screenshots in the PR body.';

const reviewRequest =
  /\b(?:review(?:s|ed|ing)?|look(?:ing)?|check(?:ing)?|test(?:s|ing)?|approv(?:e[ds]?|als?|ing)|design|merg(?:e|ing)|inspect(?:ion)?|preview|sign[ -]?off)\b|看|审|審|测|測|验|驗|批准/iu;

const cardReviewRequest =
  /(?:^\s*|[,.;!?]\s+|[，。；！？]\s*)(?:(?:please|(?:can|could|would|will) you|i(?:['\u2019]d| would) like you to)\s+)*(?:(?:review|look at|(?:take|have) a look|check|test|approve|merge|inspect|preview|sign[ -]?off|phone[ -](?:test(?:ing)?|qa)|ui (?:review|test|qa|approval))\b|(?:请|請)?(?:看|审阅|審閱|检查|檢查|测试|測試|验收|驗收|批准|手机测试|手機測試))/imu;

function androidUi(path: string) {
  if (/(?:^|\/)(?:androidTest|testFixtures)(?:\/|$)|(?:Test|Spec)\.(?:kt|java)$/i.test(path))
    return false;
  return (
    /(?:^|\/)res\/(?:layout|drawable|mipmap|menu|values|color|font|anim|animator|navigation|transition)(?:-[^/]+)?\//i.test(
      path
    ) ||
    /(?:^|\/)(?:ui|views?|screens?|compose|components?|widgets?)\/.*\.(?:kt|java)$/i.test(path) ||
    /(?:Activity|Fragment|View|Screen|Dialog|Composable|BottomSheet)\.(?:kt|java)$/.test(path)
  );
}

const sourceFiles = z.record(
  z.string(),
  z.object({ text: z.string().nullable(), isTruncated: z.boolean() }).nullable()
);
const sourceResponse = z.object({ data: z.object({ repository: sourceFiles }) });

export async function hasComposeUi(
  target: ParsedPrUrl,
  files: readonly string[],
  head: string | undefined,
  read: typeof runCodingGh,
  deleted: readonly string[] = [],
  base?: string
) {
  const paths = files.filter(
    (path) =>
      path.endsWith('.kt') &&
      !/(?:^|\/)(?:__tests__|tests?|androidTest|testFixtures)\/|(?:Test|Spec|\.test|\.spec)\.kt$/i.test(
        path
      )
  );
  for (let start = 0; start < paths.length; start += 20) {
    const batch = paths.slice(start, start + 20);
    const fields = batch.map((path, i) => {
      const sha = deleted.includes(path) ? base : head;
      if (!sha || !/^[a-f0-9]{40}$/i.test(sha)) throw new Error('Missing Kotlin source revision');
      return `f${i}:object(expression:${JSON.stringify(sha + ':' + path)}){... on Blob{text isTruncated}}`;
    });
    const result = await read(
      [
        'gh',
        'api',
        'graphql',
        '--hostname',
        target.host,
        '-f',
        'owner=' + target.owner,
        '-f',
        'name=' + target.repo,
        '-f',
        `query=query CodingCompose($owner:String!,$name:String!){repository(owner:$owner,name:$name){${fields.join(' ')}}}`,
      ],
      'graphql'
    );
    if (!result.ok) throw Object.assign(new Error(result.error), result);
    const { repository } = sourceResponse.parse(result.data).data;
    for (const [i] of batch.entries()) {
      const file = repository['f' + i];
      if (file === undefined) throw new Error('Incomplete Kotlin source response');
      if (!file || file.isTruncated || file.text === null) return true;
      if (/@(?:androidx\.compose\.runtime\.)?Composable\b/.test(file.text)) return true;
    }
  }
  return false;
}

export function missingScreenshots({
  composeUi = false,
  card = '',
  purpose = '',
  body = '',
  files,
  labels,
}: {
  composeUi?: boolean;
  card?: string;
  purpose?: string;
  body?: string;
  files?: readonly string[] | null;
  labels?: readonly string[] | null;
}) {
  const wording = [card, purpose].join('\n');
  const ui =
    composeUi ||
    labels?.some((label) => /^ui$/i.test(label)) ||
    files?.some(
      (path) =>
        !/(?:^|\/)(__tests__|tests?)\/|\.(test|spec)\./i.test(path) &&
        (androidUi(path) ||
          /\.(tsx|jsx|vue|svelte|css|scss|storyboard)$/i.test(path) ||
          (!/(?:^|\/)[^/]*Tests\//i.test(path) &&
            (/(?:^|\/)Views?\/.*\.swift$/i.test(path) ||
              /(?:View|Screen|ViewController)\.swift$/.test(path))))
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
  const purpose = proposal.nonApprovalPurpose;
  const approval = proposal.intent?.pack === 'coding' && proposal.intent.kind === 'merge_approval';
  const requestsReview = [proposal.text, proposal.document, purpose].some((part) =>
    cardReviewRequest.test(part ?? '')
  );
  if (!approval && !requestsReview) return null;
  const card = [
    proposal.text,
    proposal.document,
    ...Object.values(proposal.details ?? {}),
    ...(proposal.options ?? []),
  ].join('\n');
  const required = missingScreenshots({ card, purpose });
  for (const match of card.matchAll(
    /(?:^|[\s(`"'<>:])(\/(?!\/)(?:(?!\s\/)[^\r\n`"<>])*?\.(?:png|jpe?g))(?=$|[\s)`"',.>])/gi
  )) {
    try {
      if ((await stat(match[1])).isFile()) return null;
    } catch {}
  }
  const check = proposal.retireWhen;
  const linked = check?.pack === 'coding' ? codingNamedPrKeys({ check }) : [];
  const urls = new Set([
    ...linked,
    ...(card.match(/https?:\/\/[\w.-]+\/[\w.-]+\/[\w.-]+\/pull\/\d+/gi) ?? []),
  ]);
  let watched: Set<string> | undefined;
  const tracks = async (repo: string) => {
    watched ??= new Set((await watchedRepos()).map((name) => name.toLowerCase()));
    return watched.has(repo.toLowerCase());
  };
  for (const url of urls) {
    const target = codingApprovalUrl(url);
    if (!target) continue;
    const repo = `${target.owner}/${target.repo}`;
    if (!required && !approval && !linked.includes(url) && !(await tracks(repo))) continue;
    const result = await read(
      ['gh', 'pr', 'view', url, '--json', 'body,files,labels,changedFiles,headRefOid,baseRefOid'],
      'graphql'
    );
    if (!result.ok) {
      if (!approval && !linked.includes(url) && !(await tracks(repo)))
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
        changedFiles: z.number().int().nonnegative().optional(),
        headRefOid: z.string().optional(),
        baseRefOid: z.string().optional(),
        files: z
          .array(z.object({ path: z.string(), changeType: z.string().optional() }))
          .optional(),
        labels: z.array(z.object({ name: z.string() })).optional(),
      })
      .parse(result.data);
    if (hasScreenshotLink(pr.body)) return null;
    let nodes = pr.files ?? [];
    let files = nodes.map((file) => file.path);
    if (
      pr.changedFiles !== undefined &&
      (new Set(files).size !== pr.changedFiles ||
        nodes.some((file) => file.path.endsWith('.kt') && !file.changeType))
    ) {
      const pages = await read(codingPrFileArgs(target), 'graphql');
      if (!pages.ok) throw Object.assign(new Error(pages.error), pages);
      const data = CodingPrFilePages.parse(pages.data);
      const { headRefOid, baseRefOid } = pr;
      nodes = data.flatMap((page) => page.data.repository.pullRequest.files.nodes);
      files = nodes.map((file) => file.path);
      if (
        !headRefOid ||
        !baseRefOid ||
        !codingPrFilePagesMatch(data, { headRefOid, baseRefOid }) ||
        files.length !== pr.changedFiles ||
        new Set(files).size !== pr.changedFiles
      )
        throw new Error('Incomplete or stale pull request files. Retry the review request.');
    }
    if (
      missingScreenshots({ files, labels: pr.labels?.map((label) => label.name) }) ||
      (await hasComposeUi(
        target,
        files,
        pr.headRefOid,
        read,
        nodes.filter((file) => file.changeType === 'DELETED').map((file) => file.path),
        pr.baseRefOid
      ))
    )
      return screenshotReason;
  }
  return required ? screenshotReason : null;
}
