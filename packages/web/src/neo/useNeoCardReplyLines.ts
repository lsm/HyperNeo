import type { NeoAskEntry, NeoQuestionEntry } from '@hyperneo/shared/types/neo-ask';
import { useEffect, useRef, useState } from 'preact/hooks';
import {
  type NeoPublicEntry,
  neoCardAsksLeftOpen,
  neoCardReplyLines,
  neoCardReplyReads,
  neoPublicationCardReference,
} from './public-conversation.ts';
import type { SearchQuestion } from './standalone-search-question.ts';

export function useNeoCardReplyLines(
  entries: readonly NeoPublicEntry[],
  open: readonly NeoAskEntry[],
  load: (askId: string) => Promise<NeoAskEntry>,
  standalone: readonly NeoQuestionEntry[],
  loadQuestion: (questionId: string) => Promise<SearchQuestion | null>
) {
  const [read, setRead] = useState(() => ({
    asks: new Map<string, NeoAskEntry>(),
    questions: new Map<string, SearchQuestion>(),
  }));
  const before = useRef({ open, standalone });
  const inFlight = useRef(new Map<string, Promise<unknown>>());
  const replies = JSON.stringify(
    entries.flatMap((entry) => {
      if (entry.kind !== 'publication') return [];
      const reference = neoPublicationCardReference(entry.publication);
      return reference ? [[reference.askId, reference.questionId]] : [];
    })
  );
  useEffect(() => {
    const asks = neoCardAsksLeftOpen(before.current.open, open);
    const questions = before.current.standalone
      .filter(({ id }) => !standalone.some((question) => question.id === id))
      .map(({ id }) => id);
    before.current = { open, standalone };
    const next = { asks: new Map(read.asks), questions: new Map(read.questions) };
    for (const id of asks) {
      inFlight.current.delete(`asks:${id}`);
      next.asks.delete(id);
    }
    for (const id of questions) {
      inFlight.current.delete(`questions:${id}`);
      next.questions.delete(id);
    }
    if (asks.length || questions.length) setRead(next);

    function request<K extends keyof typeof read, T extends NeoAskEntry | SearchQuestion>(
      kind: K,
      id: string,
      fetch: (id: string) => Promise<T | null>,
      update: (cache: typeof read, value: T) => typeof read
    ) {
      const key = `${kind}:${id}`;
      if (inFlight.current.has(key)) return;
      const pending = fetch(id);
      inFlight.current.set(key, pending);
      void pending
        .then((value) => {
          if (inFlight.current.get(key) !== pending) return;
          inFlight.current.delete(key);
          if (value) setRead((cache) => update(cache, value));
        })
        .catch(() => {
          if (inFlight.current.get(key) === pending) inFlight.current.delete(key);
        });
    }
    const required = neoCardReplyReads(entries, open, next.asks, {
      open: standalone,
      read: next.questions,
    });
    for (const id of required.asks)
      request('asks', id, load, (cache, value) => ({
        ...cache,
        asks: new Map(cache.asks).set(id, value),
      }));
    for (const id of required.questions)
      request('questions', id, loadQuestion, (cache, value) => ({
        ...cache,
        questions: new Map(cache.questions).set(id, value),
      }));
  }, [replies, open, standalone, read]);
  return neoCardReplyLines(entries, open, read.asks, { open: standalone, read: read.questions });
}
