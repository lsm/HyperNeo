import type { CodingDaemonMergeFacts } from './daemon-merge-gates.ts';
import type { CodingMergePolicy } from './pr-ledger.ts';
import type { ArtifactRef } from '@hyperneo/shared/types/artifact-file';
import type { Database } from '../../../../storage/sqlite-compat.ts';
import { gatewayFor } from '../../../../storage/db-gateway/db-gateway.ts';
import { codingTodoPrReads } from './todo-prs.ts';
import { codingMergeSignoffWrites } from './merge-signoff-write.ts';
import { captureSignoffFiles } from './pr-file-operation.ts';
import { signoffImages } from './merge-preview.ts';

export async function refreshMergePreview(db: Database, url: string, head: string, body: string) {
  const images = signoffImages(url, body);
  if (!images.length) return false;
  const gateway = gatewayFor(db);
  const owner = () =>
    gateway.call(codingTodoPrReads, 'mergePreviewOwner', url, head, images.length);
  const askId = await owner();
  if (!askId) return false;
  const current = async () => {
    const active = await owner();
    return active === askId;
  };
  const files = await captureImages(db, askId, url, images, current);
  return (
    files.length > 0 &&
    gateway.call(codingMergeSignoffWrites, 'attach', url, head, askId, images.length, files)
  );
}

export async function askMergeSignoff(
  db: Database,
  url: string,
  facts: Extract<CodingDaemonMergeFacts, { ok: true }>,
  policy: CodingMergePolicy
) {
  const gateway = gatewayFor(db);
  const result = await gateway.call(codingMergeSignoffWrites, 'ask', url, facts, policy);
  if (typeof result === 'boolean') return result;
  const { askId } = result;
  const images = signoffImages(url, facts.body ?? '');
  if (images.length < 2) return 'screenshots';
  const current = async () =>
    (await gateway.call(codingTodoPrReads, 'mergePreviewOwner', url, facts.head)) === askId;
  const files = await captureImages(db, askId, url, images, current);
  if (files.length !== images.length) return 'screenshots';
  return (
    (await gateway.call(codingMergeSignoffWrites, 'ask', url, facts, policy, { askId, files })) ===
    true
  );
}

async function captureImages(
  db: Database,
  askId: string,
  url: string,
  images: ReturnType<typeof signoffImages>,
  current: () => Promise<boolean>
) {
  const files: ArtifactRef[] = [];
  for (const { sha, path, label } of images) {
    const result = await captureSignoffFiles(db, askId, url, sha, [path], current, label).catch(
      () => null
    );
    const file = result?.artifacts?.[0];
    if (file?.kind === 'image') files.push(file);
  }
  return files;
}
