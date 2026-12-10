import { CLAUDE_RC_READ_REQUEST, fillPrompt } from '@hyperneo/prompts';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import {
  awaitClaudeReceiptTurn,
  type ClaudeDesktopAdapterDeps,
  type ClaudeDesktopRecord,
  type ClaudeLiveSession,
  type ClaudeTranscriptEntry,
  claudeReceiptTurn,
  sendClaudeMessage,
} from './claude-desktop-adapter.ts';
import type { Rejected, Result, WorkCallContext, WorkDelivery } from './types.ts';
import { reject } from './work-operations.ts';

const GET_SESSION = 'mcp__ccd_session_mgmt__get_session';
const SET_REMOTE_CONTROL = 'mcp__ccd_session_mgmt__set_remote_control';
const ToolUse = z.object({
  type: z.literal('tool_use'),
  id: z.string(),
  name: z.string(),
  input: z.object({ session_id: z.string(), enabled: z.boolean().optional() }),
});
const ToolResult = z.object({
  type: z.literal('tool_result'),
  tool_use_id: z.string(),
  is_error: z.boolean().optional(),
  content: z.union([
    z.string(),
    z.tuple([z.object({ type: z.literal('text'), text: z.string() })]),
  ]),
});
const NativeRead = z.object({ remoteControlActive: z.boolean() });
const NativeSwitch = z.object({
  sessionId: z.string(),
  remoteControlState: z.enum(['connecting', 'on']),
});

export type ClaudeRemoteControlRead = 'on' | 'off' | 'unavailable';
export type ClaudeRemoteControlSwitch =
  | 'accepted'
  | 'refused'
  | 'permission_denied'
  | 'unavailable';
type Receipt = WorkDelivery['receipt'];
type Helper = ClaudeDesktopRecord & { cliSessionId: string };

function nativeResult(
  rows: readonly ClaudeTranscriptEntry[],
  name: typeof GET_SESSION | typeof SET_REMOTE_CONTROL,
  targetId: string,
  enabled = true
) {
  const uses = new Set<string>();
  let result: z.infer<typeof ToolResult> | undefined;
  for (const { type, message } of rows) {
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) {
      if (type === 'assistant') {
        const call = ToolUse.safeParse(block);
        if (
          call.success &&
          call.data.name === name &&
          call.data.input.session_id === targetId &&
          (name !== SET_REMOTE_CONTROL || call.data.input.enabled === enabled)
        )
          uses.add(call.data.id);
      }
      if (type === 'user') {
        const found = ToolResult.safeParse(block);
        if (found.success && uses.has(found.data.tool_use_id)) result = found.data;
      }
    }
  }
  if (!result) return undefined;
  return {
    error: result.is_error === true,
    text: typeof result.content === 'string' ? result.content : result.content[0].text,
  };
}

function nativeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function nativeRead(
  rows: readonly ClaudeTranscriptEntry[],
  targetId: string
): ClaudeRemoteControlRead {
  const result = nativeResult(rows, GET_SESSION, targetId);
  if (!result || result.error) return 'unavailable';
  const read = NativeRead.safeParse(nativeJson(result.text));
  return read.success ? (read.data.remoteControlActive ? 'on' : 'off') : 'unavailable';
}

function nativeSwitch(
  rows: readonly ClaudeTranscriptEntry[],
  targetId: string
): ClaudeRemoteControlSwitch {
  const result = nativeResult(rows, SET_REMOTE_CONTROL, targetId);
  if (!result) return 'unavailable';
  if (result.error) {
    if (
      result.text.startsWith(
        'Permission for this action was denied by the Claude Code auto mode classifier.'
      )
    )
      return 'permission_denied';
    const refused =
      result.text.startsWith(`Remote Control for session ${targetId} (`) &&
      result.text.endsWith(
        ' was not turned on: "Remote Control requires an active session. Send a message first." It is off now.'
      );
    return refused ? 'refused' : 'unavailable';
  }
  const switched = NativeSwitch.safeParse(nativeJson(result.text));
  return switched.success && switched.data.sessionId === targetId ? 'accepted' : 'unavailable';
}

export function claudeRemoteControlRead(
  lines: readonly string[],
  receipt: Receipt,
  helperId: string,
  targetId: string
): ClaudeRemoteControlRead {
  return nativeRead(claudeReceiptTurn(lines, receipt, helperId) ?? [], targetId);
}

export function claudeRemoteControlSwitch(
  lines: readonly string[],
  receipt: Receipt,
  helperId: string,
  targetId: string
): ClaudeRemoteControlSwitch {
  return nativeSwitch(claudeReceiptTurn(lines, receipt, helperId) ?? [], targetId);
}

export async function awaitClaudeRemoteControlSwitch(
  sent: Result<WorkDelivery>,
  helper: Helper,
  targetId: string,
  deps: Pick<ClaudeDesktopAdapterDeps, 'projectsDir' | 'sleep'>
): Promise<ClaudeRemoteControlSwitch> {
  if (!sent.ok || !sent.value.delivered) return 'unavailable';
  return nativeSwitch(await awaitClaudeReceiptTurn(helper, sent.value.receipt, deps), targetId);
}

export async function awaitClaudeRemoteControlOff(
  sent: Result<WorkDelivery>,
  helper: Helper,
  targetId: string,
  deps: Pick<ClaudeDesktopAdapterDeps, 'projectsDir' | 'sleep'>
): Promise<Rejected | null> {
  if (!sent.ok) return sent;
  const rows = sent.value.delivered
    ? await awaitClaudeReceiptTurn(helper, sent.value.receipt, deps)
    : [];
  const result = nativeResult(rows, SET_REMOTE_CONTROL, targetId, false);
  if (!result)
    return reject(
      'not_delivered',
      'Claude Desktop did not confirm the Remote Control off request.'
    );
  return result.error ? reject('not_delivered', result.text) : null;
}

export const probeClaudeRemoteControl = (
  superpipe({})('claude-remote-control-native-read') as PipelineAPI
)
  .input(['helper', 'liveSessions', 'targetId', 'deps', 'context'])
  .pipe(
    (targetId: string) =>
      fillPrompt(CLAUDE_RC_READ_REQUEST, {
        input: JSON.stringify({ session_id: targetId }),
      }),
    'targetId',
    'message'
  )
  .pipe(sendClaudeMessage, ['helper', 'liveSessions', 'message', 'deps', 'context'], 'sent')
  .pipe(
    (sent: Result<WorkDelivery>, helper: Helper, deps: ClaudeDesktopAdapterDeps) =>
      !sent.ok
        ? sent
        : sent.value.delivered
          ? awaitClaudeReceiptTurn(helper, sent.value.receipt, deps)
          : [],
    ['sent', 'helper', 'deps'],
    'rows'
  )
  .pipe(
    (rows: readonly ClaudeTranscriptEntry[] | Rejected, targetId: string) =>
      'ok' in rows ? rows : nativeRead(rows, targetId),
    ['rows', 'targetId'],
    'state'
  )
  .endAsync('state') as (
  helper: Helper,
  liveSessions: readonly ClaudeLiveSession[],
  targetId: string,
  deps: ClaudeDesktopAdapterDeps,
  context?: WorkCallContext
) => Promise<ClaudeRemoteControlRead | Rejected>;
