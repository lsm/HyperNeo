export const RETIRED_LONG_HORIZON_TEMPLATE_KEYS = [
  'task-manager.default',
  'product-quality-manager.default',
  'release-manager.default',
  'security-auditor.default',
  'marketing.default',
  'sales.default',
  'research.default',
  'family-ops-chores.default',
] as const;

export const RELOCATED_FROM_LABEL_PREFIX = 'relocated-from:';

export function isRelocationMarkerLabel(label: string): boolean {
  return label.startsWith(RELOCATED_FROM_LABEL_PREFIX);
}
