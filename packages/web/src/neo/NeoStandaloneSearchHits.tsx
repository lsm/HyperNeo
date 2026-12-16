import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { connectionManager } from '../lib/connection-manager.ts';
import { t } from '../lib/i18n/index.ts';
import MarkdownRenderer from '../components/chat/MarkdownRenderer.tsx';
import { Modal } from '../components/ui/Modal.tsx';
import { neoQuestionAnswerLabel } from './NeoAskTodos.tsx';
import { neoQuestionText } from './todo-status.ts';
import type { StandaloneSearchHit } from './useNeoWorkSearch.ts';
import { type SearchQuestion, readSearchQuestion } from './standalone-search-question.ts';

export function NeoStandaloneSearchHits({
  hits,
  onOpen,
}: {
  hits: readonly StandaloneSearchHit[];
  onOpen: (questionId: string) => void;
}) {
  const active = useRef(true);
  const opener = useRef<HTMLButtonElement | null>(null);
  const [pending, setPending] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [closed, setClosed] = useState<SearchQuestion | null>(null);
  useLayoutEffect(
    () => () => {
      active.current = false;
    },
    []
  );
  async function open(questionId: string, button: HTMLButtonElement) {
    opener.current = button;
    setPending(true);
    setUnavailable(false);
    const question = await connectionManager
      .getHub()
      .then((hub) => readSearchQuestion(questionId, hub))
      .catch(() => null);
    if (!active.current) return;
    setPending(false);
    if (!question) setUnavailable(true);
    else if (question.state === 'open') onOpen(question.id);
    else setClosed(question);
  }

  return (
    <div class="mt-3 space-y-2">
      {pending && <p role="status">{t('chat.cardOpening')}</p>}
      {unavailable && <p role="status">{t('chat.cardUnavailable')}</p>}
      {hits.map(({ questionId, snippet }) => (
        <button
          key={questionId}
          type="button"
          class="block w-full rounded-xl border border-line px-3 py-2 text-left text-sm break-words hover:bg-fill"
          disabled={pending}
          onClick={(event) => void open(questionId, event.currentTarget)}
        >
          {snippet}
        </button>
      ))}
      {closed && (
        <NeoClosedQuestion
          question={closed}
          onClose={() => {
            setClosed(null);
            opener.current?.focus();
          }}
        />
      )}
    </div>
  );
}

export function NeoClosedQuestion({
  question,
  onClose,
}: {
  question: SearchQuestion;
  onClose: () => void;
}) {
  return (
    <Modal
      isOpen
      onClose={onClose}
      title={t(question.state === 'answered' ? 'ask.answered' : 'ask.retired')}
    >
      <MarkdownRenderer content={neoQuestionText(question)} class="neo-markdown break-words" />
      {question.document && <MarkdownRenderer content={question.document} class="neo-markdown" />}
      <p class="mt-3 text-sm text-fg-muted">
        {question.state === 'answered'
          ? neoQuestionAnswerLabel(question, [])
          : question.retiredReason}
      </p>
    </Modal>
  );
}
