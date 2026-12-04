import type { NeoQuestion } from '@hyperneo/shared/types/neo-ask';
import { neoDerivedId } from '../derived-id.ts';

function homeConflictQuestionId(root: string, local: string, remote: string): string {
  return neoDerivedId(
    `home-conflict-question:${neoDerivedId(JSON.stringify([root, local, remote]))}`
  );
}

export function homeConflictBinding(question: Pick<NeoQuestion, 'id' | 'document'>, root: string) {
  const revisions = [
    ...(question.document ?? '').matchAll(/^(?:Local|Remote) \(([a-f0-9]{40,64})\)$/gm),
  ].map((match) => match[1]);
  return revisions.flatMap((local) =>
    revisions
      .filter((remote) => homeConflictQuestionId(root, local, remote) === question.id)
      .map((remote) => ({ local, remote }))
  )[0];
}

export function recordedHomeChoice(question: Pick<NeoQuestion, 'answer'>) {
  const picked = [question.answer].flat();
  return picked.length === 1 && (picked[0] === 'Keep local' || picked[0] === 'Use remote')
    ? picked[0]
    : null;
}
