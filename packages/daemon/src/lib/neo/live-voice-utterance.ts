import type { NeoConversationAskInput } from '@hyperneo/shared/types/neo-conversation-ask';

const WINDOW_MS = 2000;
const LONG = 12;

const terms = (content: NeoConversationAskInput['content']): string | null => {
  const blocks: readonly { type: string; text?: string }[] =
    typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  if (blocks.some((block) => block.type !== 'text')) return null;
  return blocks
    .map((block) => block.text ?? '')
    .join(' ')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, ' ')
    .trim();
};

const words = (content: NeoConversationAskInput['content']): string | null =>
  terms(content)?.replaceAll(' ', '') ?? null;

const bigrams = (text: string): string[] => {
  const characters = Array.from(text);
  return characters.slice(1).map((character, index) => characters[index] + character);
};

const similarity = (left: string, right: string): number => {
  const pairs = bigrams(right);
  const shared = bigrams(left).filter((pair) => {
    const index = pairs.indexOf(pair);
    if (index < 0) return false;
    pairs.splice(index, 1);
    return true;
  }).length;
  return (2 * shared) / (bigrams(left).length + bigrams(right).length);
};

export function sameLiveUtterance(
  content: NeoConversationAskInput['content'],
  previous: { content: NeoConversationAskInput['content']; ageMs: number } | null
): boolean {
  if (!previous || previous.ageMs < 0 || previous.ageMs > WINDOW_MS) return false;
  const current = words(content);
  const before = words(previous.content);
  if (!current || !before) return false;
  if (current === before) return true;
  return (
    Array.from(current).length >= LONG &&
    Array.from(before).length >= LONG &&
    similarity(current, before) >= 0.9
  );
}

export function echoesSpokenReply(
  content: NeoConversationAskInput['content'],
  spoken: readonly { text: string; endedAgoMs: number | null }[]
): boolean {
  const heard = terms(content);
  if (!heard) return false;
  const compact = heard.replaceAll(' ', '');
  return spoken.some(({ text, endedAgoMs }) => {
    if (endedAgoMs !== null && (endedAgoMs < 0 || endedAgoMs > WINDOW_MS)) return false;
    const said = terms(text) ?? '';
    return (
      compact === said.replaceAll(' ', '') ||
      (heard.includes(' ') && ` ${said} `.includes(` ${heard} `)) ||
      (Array.from(compact).length >= LONG && said.replaceAll(' ', '').includes(compact))
    );
  });
}
