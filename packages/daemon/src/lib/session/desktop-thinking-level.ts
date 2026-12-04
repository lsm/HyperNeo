import { THINKING_LEVELS } from '@hyperneo/shared';

export function desktopThinkingLevelRefusal(level: unknown, field: string): string | undefined {
  if (level === undefined || THINKING_LEVELS.some((valid) => valid === level)) return;
  const received = typeof level === 'string' ? JSON.stringify(level) : 'a non-string value';
  return `${field} has an unknown thinking level (${received}). Choose one of: ${THINKING_LEVELS.join(', ')}.`;
}
