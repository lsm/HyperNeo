import { homedir } from 'node:os';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { Database } from '../../storage/sqlite-compat.ts';
import { randomUUID } from 'node:crypto';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import { artifactIdentityWrites } from '../../storage/repositories/artifact-file-identity-write.ts';
import { artifactReferenceSourceRead } from '../../storage/repositories/artifact-reference-source.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import { isLocalUser } from '../operations/caller.ts';
import { getDataDir } from '../data-dir.ts';
import { ArtifactRefSchema, ArtifactRefusalSchema } from './file-contracts.ts';
import { planStoredReference } from './reference-plan.ts';
import { ArtifactPrSummarySchema, boundPrSummaryReader } from './pr-summary.ts';
import { boundGitBlobReader } from './git-blob.ts';
import { artifactStorageAdmission } from './capture-admission.ts';
import { captureGitArtifact, type GitCaptureSteps } from './git-capture.ts';

export const resolveGitBlob = boundGitBlobReader(superpipe({})('artifact.reference.resolve.blob'));
export const resolvePrSummary = boundPrSummaryReader(
  superpipe({})('artifact.reference.resolve.pr')
);
export const resolveStorageAdmission = artifactStorageAdmission(
  superpipe({})('artifact.reference.resolve.admission')
);
export const resolveCaptureSteps = (
  readBlob: GitCaptureSteps['readBlob'] = resolveGitBlob
): GitCaptureSteps => ({
  capture: superpipe({})('artifact.reference.resolve.capture'),
  admission: resolveStorageAdmission,
  readBlob,
});

const context = z.strictObject({ kind: z.enum(['todo', 'ask']), id: z.string().min(1).max(200) });
const inputSchema = z.strictObject({
  sourceMessageOrCard: z.strictObject({
    kind: z.enum(['message', 'publication', 'todo']),
    id: z.string().min(1).max(200),
    revisionId: z.string().min(1).max(200).optional(),
  }),
  reference: z.string().min(1).max(4096),
  context: context.optional(),
  file: z
    .strictObject({
      path: z.string().min(1).max(4096),
      headSha: z.string().regex(/^[a-f0-9]{40}$/),
    })
    .optional(),
  requestId: z.string().uuid(),
});
type Input = z.infer<typeof inputSchema>;
const unavailable = () => ({ accepted: false as const, reason: 'unavailable' as const });

export function createArtifactReferenceResolve(
  database: () => Database,
  data = getDataDir(),
  home = homedir(),
  readPr = resolvePrSummary,
  readGit = resolveGitBlob
) {
  async function plan(input: Input, caller: OperationCaller) {
    const db = database();
    const daemonId = await gatewayFor(db).call(artifactIdentityWrites, 'ensure', randomUUID());
    const selected = await planStoredReference(
      { source: input.sourceMessageOrCard, reference: input.reference, context: input.context },
      caller,
      {
        daemonId,
        home,
        loadSource: (key) =>
          gatewayFor(db).run(artifactReferenceSourceRead, {
            key,
            caller: { source: caller.source, principal: caller.principal },
            daemonId,
            home,
          }),
      }
    );
    if (!selected.accepted || !input.file) return selected;
    if (selected.kind !== 'github-pr') return unavailable();
    const pr = await readPr(selected);
    return pr &&
      pr.headSha === input.file.headSha &&
      pr.files.some((file) => file.path === input.file!.path)
      ? {
          accepted: true as const,
          kind: 'git-blob' as const,
          context: selected.context,
          repository: selected.repository,
          sha: pr.headSha,
          path: input.file.path,
        }
      : { accepted: false as const, reason: 'source_changed' };
  }
  async function prepare(input: Input, caller: OperationCaller) {
    const result = await plan(input, caller);
    if (!result.accepted) return { reason: result };
    return { value: result };
  }
  type Plan = Extract<Awaited<ReturnType<typeof prepare>>, { value: unknown }>['value'];
  async function snapshot(selected: Plan, input: Input, caller: OperationCaller) {
    const result =
      selected.kind === 'git-blob'
        ? ((await captureGitArtifact(
            resolveCaptureSteps(readGit),
            database(),
            data,
            selected,
            input.requestId,
            async () => JSON.stringify(await plan(input, caller)) === JSON.stringify(selected),
            home
          )) as { accepted: boolean; reason?: string })
        : selected.kind === 'github-pr'
          ? await readPr(selected).then((pr) => (pr ? { accepted: true, pr } : unavailable()))
          : unavailable();
    const current = await plan(input, caller);
    if (JSON.stringify(current) !== JSON.stringify(selected)) return unavailable();
    return !result.accepted && 'reason' in result && result.reason === 'unsafe_path'
      ? unavailable()
      : result;
  }
  const resolve = (superpipe({})('artifact.reference.resolve') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      (caller: OperationCaller) =>
        isLocalUser(caller) ? { value: caller } : { reason: unavailable() },
      'caller',
      'result:resolved'
    )
    .pipe(prepare, ['input', 'resolved'], 'result:resolved')
    .pipe(
      (selected: Plan) =>
        selected.kind === 'worktree'
          ? {
              reason: {
                accepted: false,
                reason: 'client_upgrade_required',
                detail:
                  'This client uses retired local snapshot previews. Update HyperNeo and reopen the file from its message to read the current file.',
              },
            }
          : { value: selected },
      'resolved',
      'result:resolved'
    )
    .pipe(snapshot, ['resolved', 'input', 'caller'], 'resolved')
    .endAsync('resolved') as (input: Input, caller: OperationCaller) => Promise<unknown>;
  return defineOperation({
    name: 'artifact.reference.resolve',
    description:
      'Paired-human tap: resolve an exact stored message/publication/todo Git reference to an immutable file snapshot or bound GitHub PR summary. Local worktree targets are retired: client_upgrade_required tells the human to update HyperNeo and reopen the file from its message through file.reference.read; no local snapshot is created. Provide one requestId per tap and reuse it for retries. PR file selection requires its displayed headSha and listed path. Optional context chooses only among authorized source bindings. No raw-path grants, arbitrary URL fetch or agent invocation. File reads use anchored no-follow descriptors.',
    inputSchema,
    resultSchema: z.union([
      z.strictObject({
        accepted: z.literal(false),
        reason: z.literal('client_upgrade_required'),
        detail: z.string(),
      }),
      ArtifactRefusalSchema,
      z.strictObject({
        accepted: z.literal(false),
        reason: z.literal('owning_daemon_unavailable'),
      }),
      z.strictObject({
        accepted: z.literal(false),
        reason: z.literal('ambiguous_context'),
        choices: z.array(context).max(100),
      }),
      z.strictObject({
        accepted: z.literal(false),
        reason: z.literal('size_limit'),
        actualBytes: z.number().int().nonnegative(),
        limitBytes: z.number().int().positive(),
      }),
      z.strictObject({ accepted: z.literal(true), artifact: ArtifactRefSchema }),
      z.strictObject({ accepted: z.literal(true), pr: ArtifactPrSummarySchema }),
    ]),
    policy: { safetyClass: 'mutate' },
    execute: resolve,
  });
}
