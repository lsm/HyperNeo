export type HumanMessageRef = {
  id: string;
  createdAt: number;
  questionId: string | null;
  matterId: string | null;
};

export type OpenCardFact = {
  id: string;
  askId?: string;
  text: string;
  createdAt: number;
  heldAt?: number | null;
};

export type CardAfterMessage = { cardId: string; messageIds: string[]; question: string };

const matchesMessage = (card: OpenCardFact, message: HumanMessageRef) =>
  !card.heldAt &&
  card.createdAt <= message.createdAt &&
  (message.questionId === card.id ||
    (message.questionId === null && !!message.matterId && message.matterId === card.askId));

export function decideCardsAfterHumanMessage(
  openCards: readonly OpenCardFact[],
  messageRefs: readonly HumanMessageRef[]
): CardAfterMessage[] {
  return openCards.flatMap((card) => {
    const messageIds = messageRefs
      .filter((message) => matchesMessage(card, message))
      .map(({ id }) => id);
    return messageIds.length ? [{ cardId: card.id, messageIds, question: card.text }] : [];
  });
}

const squash = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase();

export function quotesHumanWords(reason: string, words: string): boolean {
  const heard = squash(words);
  const quotes = [...reason.matchAll(/“([^”]+)”|"([^"]+)"|‘([^’]+)’/g)].map(
    (match) => match[1] ?? match[2] ?? match[3]
  );
  return quotes.some((quote) => squash(quote) !== '' && heard.includes(squash(quote)));
}
