import type { ArtifactContext } from '../../lib/artifacts/file-policy.ts';
import { loadRegistrationBinding } from '../../lib/artifacts/registration-binding.ts';
import { defineDbOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { ArtifactFileRepository } from './artifact-file-repository.ts';

export const artifactCaptureBindingRead = defineDbOp({
  name: 'artifact.capture.binding',
  mode: 'read',
  run: (
    db: Database,
    { daemonId, context, home }: { daemonId: string; context: ArtifactContext; home: string }
  ) => loadRegistrationBinding(db, daemonId, context, home),
});

export const artifactCaptureReceiptRead = defineDbOp({
  name: 'artifact.capture.receipt',
  mode: 'read',
  run: (
    db: Database,
    { daemonId, context, key }: { daemonId: string; context: ArtifactContext; key: string }
  ) => new ArtifactFileRepository(db, daemonId).receipt(context, key),
});
