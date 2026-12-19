import type { NeoAskEntry, NeoQuestionEntry } from '@hyperneo/shared/types/neo-ask';
import { useEffect, useRef } from 'preact/hooks';
import { t } from '../lib/i18n/index.ts';

export type NeoApprovalCard = { questionId: string; askId?: string; summary: string };

type NativeBridge = {
  invoke: (command: string, args: Record<string, unknown>) => Promise<unknown>;
};

type BannerWindow = Window & {
  __TAURI_INTERNALS__?: NativeBridge;
  __hyperneoOpenApprovalCard?: (questionId: string) => void;
};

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
  const live = useRef(new Map<string, NeoApprovalCard>());
  const opener = useRef(open);
  opener.current = open;
  useEffect(() => {
    if (!asks) return;
    const cards = openNeoApprovalCards(asks, standalone);
    live.current = new Map(cards.map((card) => [card.questionId, card]));
    const known = seen.current;
    seen.current = new Set([...(known ?? []), ...live.current.keys()]);
    const bridge = (window as BannerWindow).__TAURI_INTERNALS__;
    if (!known || !bridge || document.hasFocus()) return;
    for (const card of cards)
      if (!known.has(card.questionId))
        void bridge
          .invoke('plugin:approval|notify', {
            title: t('neo.approvalBanner', { summary: card.summary }),
            card: card.questionId,
          })
          .catch(() => {});
  }, [asks, standalone]);
  useEffect(() => {
    const host = window as BannerWindow;
    const openCard = (questionId: string) => {
      const card = live.current.get(questionId);
      if (card) opener.current(card);
    };
    host.__hyperneoOpenApprovalCard = openCard;
    return () => {
      if (host.__hyperneoOpenApprovalCard === openCard) delete host.__hyperneoOpenApprovalCard;
    };
  }, []);
}
