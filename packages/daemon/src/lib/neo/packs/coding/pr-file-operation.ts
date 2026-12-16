import { neoDerivedId } from '../../derived-id.ts';
import { parsePrUrl } from '../../../github/parse-pr-url.ts';
import { neoToolDescription } from '@hyperneo/prompts';
import { homedir } from 'node:os';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { Database } from '../../../../storage/sqlite-compat.ts';
import { NeoAskTodoRepository } from '../../../../storage/repositories/neo-ask-todo-repository.ts';
import { defineOperation, type OperationCaller } from '../../../operations/registry.ts';
import { getDataDir } from '../../../data-dir.ts';
import { ArtifactRefSchema, ArtifactRefusalSchema } from '../../../artifacts/file-contracts.ts';
import { boundPrSummaryReader } from '../../../artifacts/pr-summary.ts';
import { boundGitBlobReader } from '../../../artifacts/git-blob.ts';
import { artifactStorageAdmission } from '../../../artifacts/capture-admission.ts';
import { captureGitArtifact } from '../../../artifacts/git-capture.ts';

export const prFileGitBlob = boundGitBlobReader(superpipe({})('neo.coding.pr.file.blob'));
const prFileSummary = boundPrSummaryReader(superpipe({})('neo.coding.pr.file.pr'));
const prFileStorageAdmission = artifactStorageAdmission(
  superpipe({})('neo.coding.pr.file.admission')
);

const capturedFile = z.strictObject({ accepted: z.literal(true), artifact: ArtifactRefSchema });
const inputSchema = z.strictObject({
  context: z.strictObject({ kind: z.enum(['todo', 'ask']), id: z.string().min(1).max(200) }),
  pr: z
    .string()
    .regex(
      /^(?:[\w.-]+\/[\w.-]+#[1-9]\d*|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*)$/
    )
    .meta({ examples: ['example/repo#1'] }),
  path: z.string().min(1).max(4096),
  headSha: z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .meta({ examples: ['a'.repeat(40)] }),
  requestId: z.string().uuid(),
});
type Input = z.infer<typeof inputSchema>;
const refused = (reason: 'unavailable' | 'source_changed') => ({
  accepted: false as const,
  reason,
});

function planFiles(
  askId: string,
  url: string,
  sha: string,
  paths: readonly string[],
  label?: string
) {
  const pr = parsePrUrl(url);
  if (!pr || pr.host.toLowerCase() !== 'github.com') return [];
  const repository = `${pr.host}/${pr.owner}/${pr.repo}`.toLowerCase();
  const context = { kind: 'ask' as const, id: askId };
  return paths
    .slice(0, 16)
    .map((path) => ({ repository, sha, path, context, ...(label ? { label } : {}) }));
}

async function registerFiles(
  db: Database,
  plans: ReturnType<typeof planFiles>,
  current: () => Promise<boolean>
) {
  const artifacts = [];
  for (const plan of plans) {
    const result = await captureGitArtifact(
      {
        capture: superpipe({})('neo.coding.pr.file.capture'),
        admission: prFileStorageAdmission,
        readBlob: prFileGitBlob,
      },
      db,
      getDataDir(),
      plan,
      neoDerivedId(JSON.stringify(['plan-signoff', plan])),
      current
    );
    const saved = capturedFile.safeParse(result);
    if (saved.success) artifacts.push(saved.data.artifact);
  }
  return artifacts.length ? { artifacts } : {};
}

export const captureSignoffFiles = (superpipe({})('neo.coding.plan.preview') as PipelineAPI)
  .input(['db', 'askId', 'url', 'sha', 'paths', 'current', 'label'])
  .pipe(planFiles, ['askId', 'url', 'sha', 'paths', 'label'], 'plans')
  .pipe(registerFiles, ['db', 'plans', 'current'], 'preview')
  .endAsync('preview') as (
  db: Database,
  askId: string,
  url: string,
  sha: string,
  paths: readonly string[],
  current: () => Promise<boolean>,
  label?: string
) => ReturnType<typeof registerFiles>;

export function createCodingPrFileOperation(
  database: () => Database,
  data = getDataDir(),
  home = homedir(),
  readPr = prFileSummary,
  readGit = prFileGitBlob
) {
  function owns(input: Input, caller: OperationCaller) {
    const repo = new NeoAskTodoRepository(database());
    const todo = input.context.kind === 'todo' ? repo.getTodo(input.context.id) : null;
    const ask =
      input.context.kind === 'todo'
        ? todo && repo.getMatter(todo.askId)
        : repo.getMatter(input.context.id);
    return (
      caller.source === 'mcp' &&
      caller.role === 'neo' &&
      !!ask &&
      ask.sessionId === caller.sessionId
    );
  }
  async function plan(input: Input, caller: OperationCaller) {
    if (!owns(input, caller)) return { reason: refused('unavailable') };
    const [, owner, repo, number] =
      /^(?:https:\/\/github\.com\/)?([\w.-]+)\/([\w.-]+)(?:#|\/pull\/)([1-9]\d*)$/.exec(input.pr)!;
    const repository = `github.com/${owner}/${repo}`.toLowerCase();
    const pr = await readPr({ repository, number: Number(number) });
    return pr?.headSha === input.headSha && pr.files.some((file) => file.path === input.path)
      ? { value: { repository, sha: input.headSha, path: input.path, context: input.context } }
      : { reason: refused('source_changed') };
  }
  type Plan = Extract<Awaited<ReturnType<typeof plan>>, { value: unknown }>['value'];
  const capture = (superpipe({})('neo.coding.pr.file') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(plan, ['input', 'caller'], 'result:outcome')
    .pipe(
      async (selected: Plan, input: Input, caller: OperationCaller) => {
        const current = async () => {
          const checked = await plan(input, caller);
          return 'value' in checked && JSON.stringify(checked.value) === JSON.stringify(selected);
        };
        const result = await captureGitArtifact(
          {
            capture: superpipe({})('neo.coding.pr.file.capture'),
            admission: prFileStorageAdmission,
            readBlob: readGit,
          },
          database(),
          data,
          selected,
          input.requestId,
          current,
          home
        );
        const checked = await plan(input, caller);
        return 'reason' in checked ? checked.reason : result;
      },
      ['outcome', 'input', 'caller'],
      'outcome'
    )
    .endAsync('outcome');
  return {
    ...defineOperation({
      name: 'neo.coding.pr.file',
      description: neoToolDescription('neo.coding.pr.file'),
      inputSchema,
      resultSchema: z.union([
        ArtifactRefusalSchema,
        z.strictObject({
          accepted: z.literal(false),
          reason: z.literal('size_limit'),
          actualBytes: z.number().int().nonnegative(),
          limitBytes: z.number().int().positive(),
        }),
        capturedFile,
      ]),
      policy: { safetyClass: 'mutate', roles: ['neo'] },
      execute: capture,
    }),
    pipelineRunner: capture,
  };
}
