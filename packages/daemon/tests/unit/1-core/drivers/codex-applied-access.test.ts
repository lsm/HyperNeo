import { describe, expect, test } from 'vitest';
import { checkCodexAppliedAccess } from '../../../../src/lib/drivers/codex-desktop-adapter';

const input = {
  started: {
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    sandbox: { type: 'workspaceWrite' },
  },
  access: {
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    sandbox: 'workspace-write',
  },
  sandbox: null,
  permissionMode: 'acceptEdits',
  threadId: 'th1',
} as const;

describe('checkCodexAppliedAccess', () => {
  test('refuses a different prepared worker profile', () => {
    expect(
      checkCodexAppliedAccess({
        ...input,
        started: { ...input.started, activePermissionProfile: { id: 'another-profile' } },
        sandbox: { permissions: 'hyperneo-worker' },
      })
    ).toEqual({
      reason: 'not_delivered',
      detail: 'Codex did not confirm the prepared worker permission profile.',
    });
  });

  test('refuses a different approval policy and keeps the original detail', () => {
    expect(
      checkCodexAppliedAccess({
        ...input,
        started: { ...input.started, approvalPolicy: 'never' },
      })
    ).toEqual({
      reason: 'unsupported',
      detail:
        'Codex applied approval never and sandbox workspaceWrite, not on-request and workspace-write for permission mode acceptEdits. Thread th1 was created without its first turn.',
    });
  });

  test('refuses a missing expected reviewer', () => {
    expect(
      checkCodexAppliedAccess({
        ...input,
        started: { ...input.started, approvalsReviewer: undefined },
      })
    ).toMatchObject({ reason: 'unsupported' });
  });

  test('refuses a different sandbox type without a worker profile', () => {
    expect(
      checkCodexAppliedAccess({
        ...input,
        started: { ...input.started, sandbox: { type: 'readOnly' } },
      })
    ).toMatchObject({ reason: 'unsupported' });
  });

  test('accepts a different approval policy when no permission mode was set', () => {
    expect(
      checkCodexAppliedAccess({
        ...input,
        started: { ...input.started, approvalPolicy: 'never' },
        permissionMode: undefined,
      })
    ).toBeNull();
  });
});
