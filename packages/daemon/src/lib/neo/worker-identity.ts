import { parseRemoteAddress } from '../mailbox/address.ts';
import { isWorkerAdapter } from '@hyperneo/shared/types/worker-identity';
import type { WorkRef } from '../drivers/types.ts';

export function sessionWorkerRef(id: string, local: boolean): WorkRef {
  const remote = parseRemoteAddress(id);
  if (remote) {
    const target = remote.sessionId.startsWith('claude-desktop:')
      ? { adapter: 'claude-desktop', id: remote.sessionId.slice('claude-desktop:'.length) }
      : { adapter: 'hyperneo', id: remote.sessionId };
    return { ...target, daemon: remote.daemonId };
  }
  const split = id.indexOf(':');
  return !local && split > 0 && isWorkerAdapter(id.slice(0, split))
    ? { adapter: id.slice(0, split), id: id.slice(split + 1) }
    : { adapter: 'hyperneo', id };
}
