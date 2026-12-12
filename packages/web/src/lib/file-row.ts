import type { LiveFileCheck } from './live-file-client.ts';
import type { MessageKey } from './i18n/index.ts';

const reasons = new Map<string, MessageKey>([
  ['METHOD_NOT_FOUND', 'artifact.needsUpdate'],
  ['missing', 'artifact.rowMissing'],
  ['owner_unavailable', 'artifact.rowRemote'],
  ['unknown_folder', 'artifact.unknownFolder'],
  ['forbidden', 'artifact.rowForbidden'],
  ['unreadable', 'artifact.unreadable'],
  ['size_limit', 'artifact.rowLimit'],
  ['unsupported_type', 'artifact.rowUnsupported'],
  ['source_unavailable', 'artifact.sourceUnavailable'],
  ['file_changed', 'artifact.rowChanged'],
  ['invalid_offset', 'artifact.rowChanged'],
  ['safe_open_unavailable', 'artifact.rowUnsafe'],
]);

export function fileRow(check: LiveFileCheck | 'pending') {
  if (check === 'pending') return { label: 'artifact.checking', tap: 'none' } as const;
  if (check === 'old_daemon' || 'ready' in check)
    return { label: 'artifact.openPreview', tap: 'open' } as const;
  return {
    label: reasons.get(check.reason) ?? 'artifact.rowUnavailable',
    tap: 'check_again',
  } as const;
}
