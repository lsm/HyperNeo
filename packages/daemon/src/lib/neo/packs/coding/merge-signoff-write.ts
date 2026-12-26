import { missingScreenshots } from './ui-screenshots.ts';
import { signoffImages } from './merge-preview.ts';
import type { ArtifactRef } from '@hyperneo/shared/types/artifact-file';
import type { ReactiveDatabase } from '../../../../storage/reactive-database.ts';
import type { Database } from '../../../../storage/sqlite-compat.ts';
import { defineRepositoryOp } from '../../../../storage/db-gateway/db-op.ts';
import { NeoMatterRepository } from '../../../../storage/repositories/neo-matter-repository.ts';
import { openDaemonCard } from '../../daemon-card-write.ts';
import type { CodingDaemonMergeFacts } from './daemon-merge-gates.ts';
import {
  codingMergeSignoffCard,
  codingMergeSignoffHeldBack,
  currentMergeSignoff,
  incompleteMergePreview,
  planCodingMergeSignoff,
} from './merge-signoff.ts';
import type { CodingMergePolicy } from './pr-ledger.ts';
import { codingPrKey } from './pr-key.ts';
import { codingSystemCards } from './system-cards.ts';
import { CodingTodoPrRepository } from './todo-prs.ts';

class CodingMergeSignoffRepository {
  private readonly store: NeoMatterRepository;

  constructor(
    private readonly db: Database,
    changes?: ReactiveDatabase
  ) {
    this.store = new NeoMatterRepository(db, () => {
      changes?.notifyChange('neo_matters');
      changes?.notifyChange('neo_questions');
    });
  }

  attach(url: string, head: string, askId: string, count: number, files: ArtifactRef[]) {
    const owner = new CodingTodoPrRepository(this.db).mergePreviewOwner(url, head, count);
    if (owner !== askId) return false;
    const { id, card } = currentMergeSignoff(this.store, url, head);
    const saved = card?.artifacts ?? [];
    const byId = new Map(saved.map((file) => [file.artifactId, file]));
    for (const file of files) byId.set(file.artifactId, file);
    if (byId.size <= saved.length || byId.size > count) return false;
    return this.store.attachQuestionFiles(
      id,
      askId,
      files.length === count ? files : [...byId.values()],
      Date.now()
    );
  }

  ask(
    url: string,
    facts: Extract<CodingDaemonMergeFacts, { ok: true }>,
    policy: CodingMergePolicy,
    preview?: { askId: string; files: ArtifactRef[] }
  ): boolean | 'screenshots' | { askId: string; images: ReturnType<typeof signoffImages> } {
    const key = codingPrKey(url) ?? url;
    const scopes = new CodingTodoPrRepository(this.db).mergeCardReceipts(key, facts.head);
    if (!scopes.length || new Set(scopes.map(({ askId }) => askId)).size !== 1) return false;
    const store = this.store;
    const required = missingScreenshots({ files: facts.files, labels: facts.labels });
    let { id, card } = currentMergeSignoff(store, key, facts.head, required);
    if (card && incompleteMergePreview(card, required)) {
      if (!store.retireQuestion(card, 'Rechecking merge previews', null, Date.now())) return false;
      ({ id, card } = currentMergeSignoff(store, key, facts.head, required));
    }
    const plan = planCodingMergeSignoff(card, () =>
      codingMergeSignoffHeldBack(
        key,
        scopes.flatMap(({ todoId }) => store.getTodo(todoId) ?? []),
        store.listQuestions(scopes[0].askId)
      )
    );
    if (plan !== 'open') return plan === 'waiting';
    if (required) {
      const images = signoffImages(key, facts.body ?? '', 'comparison');
      const labels = new Set(images.map(({ label }) => label));
      if (!labels.has('Before') || !labels.has('After')) return 'screenshots';
      if (!preview) return { askId: scopes[0].askId, images };
      if (preview.askId !== scopes[0].askId || preview.files.length !== images.length) return false;
    }
    openDaemonCard(
      store,
      id,
      scopes[0].askId,
      { ...codingMergeSignoffCard(key, facts, scopes[0], policy), artifacts: preview?.files },
      Date.now(),
      [{ systemCards: codingSystemCards }]
    );
    return true;
  }
}

export const codingMergeSignoffWrites = defineRepositoryOp(
  'coding.mergeSignoffWrites',
  'write',
  CodingMergeSignoffRepository,
  ['ask', 'attach']
);
