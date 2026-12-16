import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { VIDEO_MAX_BYTES, videoExtension } from '@hyperneo/shared/types/video-container';
import type { PipelineAPI, SuperPipeFactory } from 'superpipe';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import { artifactIdentityWrites } from '../../storage/repositories/artifact-file-identity-write.ts';
import {
  artifactCaptureBindingRead,
  artifactCaptureReceiptRead,
} from '../../storage/repositories/artifact-capture-read.ts';
import { artifactFileRowWrites } from '../../storage/repositories/artifact-file-row-write.ts';
import type { Database } from '../../storage/sqlite-compat.ts';
import { artifactCaptureOwner } from './capture-owner.ts';
import type { ArtifactContext } from './file-policy.ts';
import type { StorageAdmission } from './capture-admission.ts';
import type { GitBlobReader } from './git-blob.ts';
import { storedKind } from './stored-kind.ts';

type Plan = {
  repository: string;
  sha: string;
  path: string;
  label?: string;
  context: ArtifactContext;
};
export type GitCaptureSteps = {
  capture: ReturnType<SuperPipeFactory>;
  admission: StorageAdmission;
  readBlob: GitBlobReader;
};
const lanes = new WeakMap<Database, Promise<unknown>>();
export function captureGitArtifact(
  steps: GitCaptureSteps,
  db: Database,
  data: string,
  plan: Plan,
  requestId: string,
  current: () => Promise<boolean>,
  home = homedir()
) {
  const { readBlob } = steps;
  const key = `git:${requestId}`;
  const fingerprint = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
  const unavailable = () => ({ accepted: false as const, reason: 'unavailable' as const });
  async function publish(
    blob: Extract<Awaited<ReturnType<GitBlobReader>>, { accepted: true }>,
    daemonId: string
  ) {
    const readBinding = () =>
      gatewayFor(db).run(artifactCaptureBindingRead, { daemonId, context: plan.context, home });
    const binding = await readBinding();
    if (!binding || !(await current())) return unavailable();
    const matches = async () =>
      (await current()) && JSON.stringify(await readBinding()) === JSON.stringify(binding);
    const snapshot = await (await artifactCaptureOwner(db, data)).capture(
      blob.bytes,
      steps.admission,
      videoExtension(plan.path) ? VIDEO_MAX_BYTES : undefined
    );
    if (!snapshot.accepted) return snapshot;
    if (snapshot.sha256 !== blob.sha256) return unavailable();
    const kind = await storedKind(join(data, 'artifacts'), snapshot.sha256, plan.path);
    if (!kind.accepted) return kind;
    if (!kind.value) return { accepted: false, reason: 'unsupported_type' };
    if (!(await matches())) return unavailable();
    const saved = await gatewayFor(db).call(
      artifactFileRowWrites,
      'publish',
      plan.context,
      key,
      fingerprint,
      snapshot.sha256,
      {
        daemonId,
        artifactId: randomUUID(),
        title: ((plan.label ? plan.label + ' — ' : '') + plan.path.split('/').at(-1)!).slice(
          0,
          200
        ),
        kind: kind.value,
        byteLength: snapshot.byteLength,
      },
      JSON.stringify(
        binding.workerRef ?? {
          adapter: 'hyperneo',
          id: binding.workerSessionId ?? binding.neoSessionId,
        }
      ),
      plan.path,
      { kind: 'commit', repository: plan.repository, commitSha: plan.sha, blobSha: blob.blobSha }
    );
    return (await matches()) ? { accepted: true, artifact: saved.artifact } : unavailable();
  }
  const run = (steps.capture as PipelineAPI)
    .input(['plan', 'daemonId'])
    .pipe(
      async (plan: Plan) => {
        if (!(await current())) return { reason: unavailable() };
        const blob = await readBlob({
          repository: plan.repository,
          sha: plan.sha,
          path: plan.path,
        });
        return blob.accepted ? { value: blob } : { reason: blob };
      },
      'plan',
      'result:captured'
    )
    .pipe(publish, ['captured', 'daemonId'], 'captured')
    .endAsync('captured') as (plan: Plan, daemonId: string) => Promise<unknown>;
  const result = (lanes.get(db) ?? Promise.resolve())
    .catch(() => {})
    .then(async () => {
      const daemonId = await gatewayFor(db).call(artifactIdentityWrites, 'ensure', randomUUID());
      const previous = await gatewayFor(db).run(artifactCaptureReceiptRead, {
        daemonId,
        context: plan.context,
        key,
      });
      if (!previous) return run(plan, daemonId);
      if (previous.fingerprint !== fingerprint)
        return { accepted: false, reason: 'source_changed' };
      return (await current())
        ? { accepted: true, artifact: JSON.parse(previous.receipt).artifact }
        : unavailable();
    });
  lanes.set(db, result);
  return result;
}
