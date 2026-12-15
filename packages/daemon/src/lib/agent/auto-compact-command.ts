import { type DeliveryContent, flattenDeliveryText } from './message-delivery.ts';

export const AUTO_COMPACT_WINDOW_MIN = 100_000;
export const AUTO_COMPACT_COMMAND = '/autocompact';

const COMMAND = /^\/auto-?compact(?:\s+(auto|reset|unset|default|\d+(?:\.\d+)?[km]?))?$/i;

type AutoCompactCommand = { kind: 'show' } | { kind: 'set'; window: number | undefined };

export function parseAutoCompactCommand(content: DeliveryContent): AutoCompactCommand | null {
  const match = COMMAND.exec(flattenDeliveryText(content)?.trim() ?? '');
  if (!match) return null;
  const value = match[1]?.toLowerCase();
  if (value === undefined) return { kind: 'show' };
  if (!/^\d/.test(value)) return { kind: 'set', window: undefined };
  const amount = Number.parseFloat(value);
  const scale = value.endsWith('m')
    ? 1_000_000
    : value.endsWith('k') || (amount >= 100 && amount <= 1000)
      ? 1000
      : 1;
  const window = Math.round(amount * scale);
  return Number.isSafeInteger(window) && window >= AUTO_COMPACT_WINDOW_MIN
    ? { kind: 'set', window }
    : null;
}
