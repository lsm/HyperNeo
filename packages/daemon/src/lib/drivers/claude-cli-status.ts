import superpipe, { type PipelineAPI } from 'superpipe';
import {
  probeLiveClaudeSessions,
  readClaudeInputEvidence,
  readClaudeTranscript,
  recordTranscriptLimit,
  type ClaudeLiveSession,
  type ClaudeTranscriptState,
} from './claude-desktop-adapter.ts';
import { withClaudeIdentity } from './claude-runtime-identity.ts';
import { requireClaudeCliOwner, type ClaudeSessionIdentity } from './claude-session-owner.ts';
import { claudeNativePrompt, claudePromptUnconfirmed } from './claude-turn-question.ts';
import type { Rejected, Result, WorkDelivery, WorkDetail, WorkRef, WorkStatus } from './types.ts';
import { reject } from './work-operations.ts';
import { withExchange } from './work-messages.ts';
import type { DriverLimitRecorder } from './driver-limit.ts';

interface ClaudeCliStatusDeps {
  machine: string;
  projectsDir: string;
  liveSessions(): Promise<readonly ClaudeLiveSession[]>;
  folder(sessionId: string): Promise<string | null>;
  usageLimited?: DriverLimitRecorder;
  runningLink?: (session: ClaudeSessionIdentity) => Promise<string | undefined>;
}

type LiveWork = { session: ClaudeLiveSession; status: WorkStatus };
type Source = {
  folder: string | null;
  transcript: ClaudeTranscriptState | null;
  evidence: WorkDetail['inputEvidence'] | null;
};

export function claudeCliWorkStatus(status: string): LiveWork['status'] | null {
  if (status === 'busy') return 'running';
  if (status === 'waiting') return 'needs_you';
  return ['idle', 'done', 'completed'].includes(status) ? 'done' : null;
}

export function requireClaudeCliStatus(
  ref: WorkRef,
  live: readonly ClaudeLiveSession[]
): { value: LiveWork } | { reason: Rejected } {
  const unconfirmed = claudePromptUnconfirmed(
    live.find((candidate) => candidate.sessionId === ref.id)
  );
  if (unconfirmed) return { reason: unconfirmed };
  const owner = requireClaudeCliOwner(ref.id, live);
  if ('reason' in owner) return owner;
  const session = live.find((candidate) => candidate.sessionId === ref.id)!;
  const status = claudeCliWorkStatus(session.status);
  return status
    ? { value: { session, status } }
    : { reason: reject('unreachable', `Unknown Claude CLI status: ${session.status}.`) };
}

async function readCliLink({ session }: LiveWork, deps: ClaudeCliStatusDeps) {
  return (await deps.runningLink?.(session).catch(() => undefined)) ?? null;
}

async function readCliSource(
  ref: WorkRef,
  since: number | undefined,
  receipt: WorkDelivery['receipt'],
  deps: ClaudeCliStatusDeps
): Promise<Source> {
  const folder = await deps.folder(ref.id);
  const location = { cliSessionId: ref.id, ...(folder ? { cwd: folder } : {}) };
  const [transcript, evidence] = await Promise.all([
    readClaudeTranscript(location, deps, since),
    readClaudeInputEvidence(location, deps, receipt),
  ]);
  return { folder, transcript, evidence };
}

function describeCliWork(
  ref: WorkRef,
  live: LiveWork,
  source: Source,
  remoteLink: string | null,
  deps: ClaudeCliStatusDeps
): Result<WorkDetail> {
  const { transcript, evidence, folder } = source;
  const asked = live.status === 'done' ? transcript?.question : undefined;
  const question = asked ?? claudeNativePrompt(live.session);
  const waitingFor = asked
    ? asked.text.slice(0, 200)
    : live.status === 'needs_you'
      ? live.session.waitingFor
      : undefined;
  return {
    ok: true,
    value: {
      ref,
      ...withClaudeIdentity(transcript),
      title: live.session.name || 'Claude Code session',
      place: { machine: deps.machine, name: 'Claude Code', ...(folder ? { folder } : {}) },
      status: question ? 'needs_you' : live.status,
      ...(remoteLink ? { remoteLink } : {}),
      ...(!remoteLink && live.session.jobId ? { attach: live.session.jobId } : {}),
      ...(waitingFor ? { waitingFor } : {}),
      ...(question ? { turnQuestion: question } : {}),
      lastActivityAt: transcript?.lastAt ?? 0,
      ...(transcript?.turnEnds?.length ? { turnEnds: transcript.turnEnds } : {}),
      ...(transcript?.reply ? { lastReply: transcript.reply } : {}),
      ...(transcript?.replyAt !== undefined ? { lastReplyAt: transcript.replyAt } : {}),
      ...(transcript
        ? { recentInputs: transcript.inputs, ...withExchange(transcript.exchange) }
        : {}),
      ...(evidence ? { inputEvidence: evidence } : {}),
    },
  };
}

export const readClaudeCliStatus = (superpipe({})('read-claude-cli-status') as PipelineAPI)
  .input(['ref', 'since', 'receipt', 'deps'])
  .pipe(probeLiveClaudeSessions, 'deps', 'result:outcome')
  .pipe(requireClaudeCliStatus, ['ref', 'outcome'], 'result:outcome')
  .pipe((live: LiveWork) => live, 'outcome', 'live')
  .pipe(readCliSource, ['ref', 'since', 'receipt', 'deps'], 'source')
  .pipe(
    (source: Source, deps: ClaudeCliStatusDeps) => recordTranscriptLimit(source.transcript, deps),
    ['source', 'deps'],
    'limitRecorded'
  )
  .pipe(readCliLink, ['live', 'deps'], 'remoteLink')
  .pipe(describeCliWork, ['ref', 'live', 'source', 'remoteLink', 'deps'], 'outcome')
  .endAsync('outcome') as (
  ref: WorkRef,
  since: number | undefined,
  receipt: WorkDelivery['receipt'],
  deps: ClaudeCliStatusDeps
) => Promise<Result<WorkDetail>>;
