import { describe, expect, test } from 'bun:test';
import type { OperationCaller } from '../../../../src/lib/operations/registry';
import {
  resolveCreateTaskTarget,
  resolveCreatedBy,
} from '../../../../../space/src/tasks/create-task-target';
import { createTestSession } from '../../../helpers/database';

const rpc: OperationCaller = { source: 'rpc' };
const internal: OperationCaller = { source: 'internal' };
const mcp: OperationCaller = { source: 'mcp', sessionId: 'agent-session' };
const scopeReason = 'Task creation in another Space requires a session in that Space';
const spaceOnlyReason =
  'dependsOn, draft, preferredWorkflowId and workspacePath require a Space task';

describe('resolveCreateTaskTarget', () => {
  test.each([
    ['rpc standalone', rpc, undefined, {}, { value: { spaceId: undefined } }],
    ['rpc targeted', rpc, undefined, { spaceId: 'a' }, { value: { spaceId: 'a' } }],
    ['internal standalone', internal, undefined, {}, { value: { spaceId: undefined } }],
    ['internal targeted', internal, 'other', { spaceId: 'a' }, { value: { spaceId: 'a' } }],
    ['mcp session space, no input', mcp, 'a', {}, { value: { spaceId: 'a' } }],
    ['mcp matching input', mcp, 'a', { spaceId: 'a' }, { value: { spaceId: 'a' } }],
    ['mcp foreign input', mcp, 'a', { spaceId: 'b' }, { reason: scopeReason }],
    [
      'mcp outside any space requesting a space',
      mcp,
      undefined,
      { spaceId: 'b' },
      { value: { spaceId: 'b' } },
    ],
    ['mcp outside any space, no input', mcp, undefined, {}, { value: { spaceId: undefined } }],
    [
      'standalone with dependsOn',
      rpc,
      undefined,
      { dependsOn: ['x'] },
      { reason: spaceOnlyReason },
    ],
    ['standalone with draft', rpc, undefined, { draft: true }, { reason: spaceOnlyReason }],
    [
      'standalone with preferredWorkflowId',
      rpc,
      undefined,
      { preferredWorkflowId: 'wf' },
      { reason: spaceOnlyReason },
    ],
    [
      'standalone with workspacePath',
      rpc,
      undefined,
      { workspacePath: '/repo' },
      { reason: spaceOnlyReason },
    ],
    [
      'Space target with Space-only fields',
      rpc,
      undefined,
      {
        spaceId: 'a',
        dependsOn: ['x'],
        draft: true,
        preferredWorkflowId: 'wf',
        workspacePath: '/repo',
      },
      { value: { spaceId: 'a' } },
    ],
  ])('%s', (_label, caller, sessionSpaceId, input, expected) => {
    expect(resolveCreateTaskTarget(input, caller, sessionSpaceId)).toEqual(expected);
  });
});

describe('resolveCreatedBy', () => {
  test('null session yields null', () => {
    expect(resolveCreatedBy(null)).toBeNull();
  });

  test('session with provenance yields the agent name', () => {
    const base = createTestSession('s2');
    const session = {
      ...base,
      type: 'worker' as const,
      metadata: {
        ...base.metadata,
        promptProvenance: { source: 'test', hash: 'h', agentName: 'Scout' },
      },
    };
    expect(resolveCreatedBy(session)).toBe('Scout');
  });

  test('session without provenance yields null', () => {
    const session = { ...createTestSession('s3'), type: 'worker' as const };
    expect(resolveCreatedBy(session)).toBeNull();
  });
});
