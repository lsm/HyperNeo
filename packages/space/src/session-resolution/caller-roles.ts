import type { CallerAccess } from '../../../daemon/src/lib/operations/registry.ts';

declare module '../../../daemon/src/lib/operations/registry.ts' {
  interface ExtensionCallerRoles {
    workflow_worker: true;
    direct_task_worker: true;
    long_term_agent: true;
  }
}

export const SPACE_CALLER_ROLES = {
  workflow_worker: ['agent', 'artifacts', 'settings.read'],
  direct_task_worker: ['agent', 'artifacts', 'handoff'],
  long_term_agent: ['agent', 'handoff', 'settings.read', 'settings.write'],
} as const satisfies Record<string, readonly CallerAccess[]>;
