import type { NeoAskEntry } from '@hyperneo/shared/types/neo-ask';
import { useEffect, useRef, useState } from 'preact/hooks';
import {
  neoCardAsksLeftOpen,
  neoCardReplyLines,
  neoCardReplyReads,
  type NeoPublicEntry,
  neoPublicationCardReference,
} from './public-conversation.ts';

export function useNeoCardReplyLines(
  entries: readonly NeoPublicEntry[],
  open: readonly NeoAskEntry[],
  load: (askId: string) => Promise<NeoAskEntry>
) {
  const [read, setRead] = useState<ReadonlyMap<string, NeoAskEntry>>(new Map());
  const cache = useRef(read);
  const before = useRef(open);
  const inFlight = useRef(new Set<string>());
  const replies = JSON.stringify(
    entries.flatMap((entry) => {
      if (entry.kind !== 'publication') return [];
      const reference = neoPublicationCardReference(entry.publication);
      return reference ? [[reference.askId, reference.questionId]] : [];
    })
  );
  useEffect(() => {
    const left = neoCardAsksLeftOpen(before.current, open);
    before.current = open;
    if (left.length) {
      const next = new Map(cache.current);
      for (const askId of left) next.delete(askId);
      cache.current = next;
      setRead(next);
    }
    for (const askId of neoCardReplyReads(entries, open, cache.current)) {
      if (inFlight.current.has(askId)) continue;
      inFlight.current.add(askId);
      load(askId)
        .then((entry) => {
          cache.current = new Map(cache.current).set(askId, entry);
          setRead(cache.current);
        })
        .catch(() => {})
        .finally(() => inFlight.current.delete(askId));
    }
  }, [replies, open]);
  return neoCardReplyLines(entries, open, read);
}
