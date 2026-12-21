import type { PermissionMode, WorkerSandboxMode } from './settings.ts';

export const PERMISSION_MODE_LABELS: Record<PermissionMode | 'auto', string> = {
  bypassPermissions: 'Allow everything (no prompts)',
  auto: 'Auto',
  acceptEdits: 'Auto-approve file edits',
  default: 'Ask each time',
  plan: 'Plan only',
  dontAsk: 'Deny unless pre-approved',
};

export const WORKER_SANDBOX_LABELS: Record<WorkerSandboxMode, string> = {
  off: 'Off',
  always: 'Always',
  'on-demand': 'On demand',
};
