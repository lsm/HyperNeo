import type { NeoAskEntry, NeoQuestionEntry } from '@hyperneo/shared/types/neo-ask';
import { useEffect, useRef } from 'preact/hooks';
import { t } from '../lib/i18n/index.ts';

export type NeoApprovalCard = { questionId: string; askId?: string; summary: string };

type NativeBridge = {
  invoke: (command: string, args: Record<string, unknown>) => Promise<unknown>;
};

const nativeBridge = () =>
  (window as Window & { __TAURI_INTERNALS__?: NativeBridge }).__TAURI_INTERNALS__;

export function openNeoApprovalCards(
  asks: readonly NeoAskEntry[] | undefined,
  standalone: readonly NeoQuestionEntry[] | undefined
): NeoApprovalCard[] {
  const card = (question: NeoQuestionEntry, askId?: string) =>
    question.state === 'open' && question.action
      ? [{ questionId: question.id, askId, summary: question.action.summary }]
      : [];
  return [
    ...(asks ?? []).flatMap((entry) =>
      entry.questions.flatMap((question) => card(question, entry.ask.id))
    ),
    ...(standalone ?? []).flatMap((question) => card(question)),
  ];
}

export function useNeoApprovalBanner(
  asks: readonly NeoAskEntry[] | undefined,
  standalone: readonly NeoQuestionEntry[] | undefined,
  open: (card: NeoApprovalCard) => void
): void {
  const seen = useRef<Set<string> | null>(null);
  const live = useRef(new Set<string>());
  const pending = useRef<NeoApprovalCard | null>(null);
  const opener = useRef(open);
  opener.current = open;
  useEffect(() => {
    if (!asks) return;
    const cards = openNeoApprovalCards(asks, standalone);
    live.current = new Set(cards.map((card) => card.questionId));
    const known = seen.current;
    seen.current = new Set([...(known ?? []), ...live.current]);
    const bridge = nativeBridge();
    if (!known || !bridge || document.hasFocus()) return;
    const fresh = cards.filter((card) => !known.has(card.questionId));
    for (const card of fresh)
      void bridge
        .invoke('plugin:notification|notify', {
          options: { title: t('neo.approvalBanner', { summary: card.summary }) },
        })
        .catch(() => {});
    if (fresh.length) pending.current = fresh[fresh.length - 1];
  }, [asks, standalone]);
  useEffect(() => {
    const focus = () => {
      const card = pending.current;
      pending.current = null;
      if (card && live.current.has(card.questionId)) opener.current(card);
    };
    window.addEventListener('focus', focus);
    return () => window.removeEventListener('focus', focus);
  }, []);
}
