import { parseThinking, THINKING } from '@hyperneo/shared/thinking';

export function desktopThinkingLevelRefusal(level: unknown, field: string): string | undefined {
  if (level === undefined || parseThinking(level) !== undefined) return;
  const received = typeof level === 'string' ? JSON.stringify(level) : 'a non-string value';
  return `${field} has an unknown thinking level (${received}). Choose one of: ${THINKING.join(', ')}.`;
}
