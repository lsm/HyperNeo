import { withWorkerProvenance } from './worker-provenance.ts';
import {
  CLAUDE_DESKTOP_HELPER_ARCHIVE_REQUEST,
  CLAUDE_DESKTOP_HELPER_UNARCHIVE_REQUEST,
  CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF,
  CLAUDE_DESKTOP_WAKE_REQUEST,
  CLAUDE_RC_ACTIVATE,
  CLAUDE_RC_TOGGLE_REQUEST,
  fillPrompt,
} from '@hyperneo/prompts';
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import superpipe, { type PipelineAPI } from 'superpipe';
import { Logger } from '../logger.ts';
import { withPlanCheckSender } from '../messaging/session-reply.ts';
import type { RemoteControlState } from '@hyperneo/shared/types/remote-control';
import {
  type ClaudeDesktopAdapterDeps,
  type ClaudeDesktopRecord,
  type ClaudeLiveSession,
  type ClaudeRecordCache,
  awaitClaudeReceiptTurn,
  claudeRemoteLink,
  remoteControlKeptOn,
  importClaudeDesktopSession,
  loadClaudeDesktopRecords,
  locateClaudeTranscript,
  probeLiveClaudeSessions,
  readClaudeTranscript,
  runToExit,
  requireClaudeRecord,
  requireOpenClaudeRecord,
  sendClaudeMessage,
  waitUntilLive,
  withRemoteControl,
} from './claude-desktop-adapter.ts';
import type {
  ArchiveInputCheck,
  Rejected,
  Result,
  WorkAdapter,
  WorkCallContext,
  WorkDelivery,
  WorkSummary,
} from './types.ts';
import {
  isRetryableRemoteControlFailure,
  type RemoteControlWorkValue,
} from './remote-control-state.ts';
import {
  awaitClaudeRemoteControlSwitch,
  probeClaudeRemoteControl,
  type ClaudeRemoteControlRead,
  type ClaudeRemoteControlSwitch,
} from './claude-remote-control-probe.ts';
import {
  claudePendingTool,
  ensureClaudeHelperRules,
  HELPER_TOOLS,
} from './claude-helper-permissions.ts';
import { requireClaudePeerOwner, type ClaudeSessionIdentity } from './claude-session-owner.ts';
import { readTailLines } from './transcript-tail.ts';
import { reject } from './work-operations.ts';

const HELPER_NAME = 'Claude Desktop helper';
const LEGACY_HELPER_TITLES = ['neo-helper', 'desktop-wake'];
const DESKTOP_HELPER_PREFIX = 'desktop-helper-';
const DESKTOP_HELPER_VERSION = createHash('sha256')
  .update([CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF, ...HELPER_TOOLS].join('\n'))
  .digest('hex')
  .slice(0, 12);
const CURRENT_HELPER = `${DESKTOP_HELPER_PREFIX}${DESKTOP_HELPER_VERSION}-`;
const log = new Logger('claude-remote-control');
const HELPER_TAIL_BYTES = 256 * 1024;
const HELPER_ARCHIVE_RESEND_MS = 10 * 60_000;
const HELPER_OPEN_RETRY_MS = 10 * 60_000;
const SLOT_RECENT_MS = 10 * 60_000;
const SLOT_POLLS = 15;
const RC_ON_ATTEMPTS = 2;
const followedAt = new WeakMap<ClaudeDesktopAdapterDeps, Map<string, number>>();
const approvalPending = Symbol('approvalPending');
type HelperRejection = Rejected & { [approvalPending]?: true };
const waitingHelpers = new WeakMap<ClaudeDesktopAdapterDeps, string>();
const reportedRules = new WeakMap<ClaudeDesktopAdapterDeps, string | undefined>();

function reportHelperProblem(deps: ClaudeDesktopAdapterDeps, id: string, detail: string) {
  log.warn(detail);
  void deps
    .helperBlocked?.(id, detail, deps.now())
    .catch((error) => log.warn('Could not report the Claude Desktop helper problem', error));
}

async function checkHelperRules(deps: ClaudeDesktopAdapterDeps) {
  const problem = await ensureClaudeHelperRules(deps.helperDir, deps.homeDir);
  if (problem && reportedRules.get(deps) !== problem)
    reportHelperProblem(deps, 'allow-rules', problem);
  reportedRules.set(deps, problem);
}

async function readPendingTool(
  record: RcToggle['record'],
  deps: ClaudeDesktopAdapterDeps
): Promise<string | undefined> {
  const path = await locateClaudeTranscript(deps.projectsDir, record).catch(() => null);
  if (!path) return undefined;
  const tail = await readTailLines(path, HELPER_TAIL_BYTES).catch(() => null);
  return tail ? claudePendingTool(tail.lines) : undefined;
}

function recordFollowed(deps: ClaudeDesktopAdapterDeps, id: string) {
  const followed = followedAt.get(deps) ?? new Map<string, number>();
  followedAt.set(deps, followed.set(id, deps.now()));
}

export interface RemoteControlTarget {
  sessionId: string;
  title: string;
}

type RemoteControlOutcome = Result<{ delivered: boolean }>;
type Gate<Value> = { value: Value } | { reason: RemoteControlOutcome };
const alreadySet: { reason: RemoteControlOutcome } = {
  reason: { ok: true, value: { delivered: false } },
};
type RcToggle = {
  record: ClaudeDesktopRecord & { cliSessionId: string };
  live: boolean;
};

export function desktopHelperTitle(cliSessionId: string): string {
  return `${CURRENT_HELPER}${cliSessionId}`;
}

function isCurrentHelper(record: Pick<ClaudeDesktopRecord, 'title' | 'cliSessionId'>): boolean {
  return !!record.cliSessionId && record.title === desktopHelperTitle(record.cliSessionId);
}

function isDesktopHelper(record: Pick<ClaudeDesktopRecord, 'title' | 'cliSessionId'>): boolean {
  const version = record.title.match(/^desktop-helper-([a-f0-9]{12})-/)?.[1];
  return (
    LEGACY_HELPER_TITLES.includes(record.title) ||
    (!!version &&
      !!record.cliSessionId &&
      record.title === `${DESKTOP_HELPER_PREFIX}${version}-${record.cliSessionId}`)
  );
}

function pinnedHelper(record: ClaudeDesktopRecord): boolean {
  return record.remoteControlUserEnabled === true && isDesktopHelper(record);
}

function readyHelper(
  record: RcToggle['record'],
  liveSessions: readonly ClaudeLiveSession[],
  deps: ClaudeDesktopAdapterDeps
): { value: ReadyHelper } | { reason: HelperRejection } {
  if (pinnedHelper(record))
    if (!isDesktopLive(record.cliSessionId, liveSessions))
      return {
        reason: reject('not_delivered', `${record.title} has Remote Control on.`),
      };
  const live = liveSessions.find((candidate) => candidate.sessionId === record.cliSessionId);
  if (live?.owner !== 'desktop')
    return {
      reason: reject('unsupported', `${record.title} has no confirmed native Desktop owner.`),
    };
  if (live.status !== 'waiting') {
    if (live.status === 'idle' && waitingHelpers.get(deps) === live.sessionId)
      waitingHelpers.delete(deps);
    return { value: { record, liveSessions } };
  }
  const waitingFor = `${record.title} is waiting for ${live.waitingFor ?? 'a native permission prompt'}`;
  if (waitingHelpers.get(deps) !== live.sessionId) {
    waitingHelpers.set(deps, live.sessionId);
    void readPendingTool(record, deps).then((tool) =>
      reportHelperProblem(
        deps,
        live.sessionId,
        `${waitingFor}${tool ? ` (${tool})` : ''} in Claude Desktop. Check the approval card in Claude Desktop. Pending Remote Control requests can resume once the helper is idle.`
      )
    );
  }
  const detail = `${waitingFor} in Claude Desktop.`;
  return { reason: { ...reject('not_delivered', detail), [approvalPending]: true } };
}

export function requireDisconnectedTarget(
  target: RemoteControlTarget,
  records: readonly ClaudeDesktopRecord[]
): Gate<RemoteControlTarget> {
  if (
    isDesktopHelper({ title: target.title, cliSessionId: target.sessionId.slice('local_'.length) })
  )
    return alreadySet;
  const record = records.find((candidate) => candidate.sessionId === target.sessionId);
  if (!record || !record.cliSessionId)
    return {
      reason: reject('not_found', `${target.sessionId} is not a Claude Desktop session.`),
    };
  if (isDesktopHelper(record)) return alreadySet;
  if (record.remoteControlUserEnabled === false) return alreadySet;
  if (claudeRemoteLink(record)) return alreadySet;
  return { value: target };
}

export function findRcToggle(
  records: readonly ClaudeDesktopRecord[],
  liveSessions: readonly ClaudeLiveSession[]
): RcToggle | null {
  const live = new Set(liveSessions.map((session) => session.sessionId));
  const candidates = records
    .filter(
      (record) =>
        isCurrentHelper(record) &&
        !record.isArchived &&
        record.cliSessionId &&
        !pinnedHelper(record)
    )
    .map((record) => ({
      record: record as RcToggle['record'],
      live: live.has(record.cliSessionId as string),
    }))
    .sort(
      (a, b) => Number(b.live) - Number(a.live) || b.record.lastActivityAt - a.record.lastActivityAt
    );
  return candidates[0] ?? null;
}

export async function createHelper(
  deps: ClaudeDesktopAdapterDeps,
  titleOf: (cliSessionId: string) => string = desktopHelperTitle,
  folder = deps.helperDir,
  brief: string = CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF
): Promise<{ value: RcToggle['record'] } | { reason: Rejected }> {
  const cliSessionId = deps.newId();
  const name = titleOf(cliSessionId);
  const opened = await runToExit(
    deps,
    [
      'claude',
      '-p',
      '--session-id',
      cliSessionId,
      '-n',
      name,
      '--permission-mode',
      deps.permissionMode?.() ?? 'auto',
      '--model',
      'haiku',
      '--max-turns',
      '1',
      '--tools',
      '',
      '--strict-mcp-config',
      '--mcp-config',
      '{"mcpServers":{}}',
      '--',
      brief,
    ],
    folder
  ).catch((error: unknown) => ({
    code: -1,
    stdout: '',
    stderr: String(error),
  }));
  if (opened.code !== 0) {
    return {
      reason: reject('not_delivered', `Could not create ${name}: ${opened.stderr}`),
    };
  }
  return {
    value: {
      sessionId: `local_${cliSessionId}`,
      cliSessionId,
      cwd: folder,
      title: name,
      isArchived: false,
      lastActivityAt: deps.now(),
    },
  };
}

type ReadyHelper = {
  record: RcToggle['record'];
  liveSessions: readonly ClaudeLiveSession[];
};
type OpenHelper = { value: ReadyHelper } | { reason: HelperRejection };
const openingHelpers = new WeakMap<ClaudeDesktopAdapterDeps, Promise<OpenHelper>>();
const createdHelpers = new WeakMap<ClaudeDesktopAdapterDeps, RcToggle['record']>();
const archiveRequests = new WeakMap<ClaudeDesktopAdapterDeps, Map<string, number>>();
const failedOpens = new WeakMap<ClaudeDesktopAdapterDeps, number>();
const failedDesktopHelpers = new WeakMap<ClaudeDesktopAdapterDeps, Set<string>>();

const COMPACT_MARK = '"isCompactSummary":true';
const compactScan = new WeakMap<ClaudeDesktopAdapterDeps, Map<string, number | true>>();

async function compacted(record: RcToggle['record'], deps: ClaudeDesktopAdapterDeps) {
  const scanned = compactScan.get(deps) ?? new Map<string, number | true>();
  compactScan.set(deps, scanned);
  const from = scanned.get(record.cliSessionId);
  if (from === true) return true;
  const path = await locateClaudeTranscript(deps.projectsDir, record);
  const file = path ? await open(path).catch(() => null) : null;
  if (!file) return false;
  try {
    const { size } = await file.stat();
    let position = Math.max(
      0,
      (from !== undefined && from <= size ? from : 0) - COMPACT_MARK.length
    );
    const buffer = Buffer.alloc(1 << 20);
    for (;;) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
      if (!bytesRead) break;
      if (buffer.subarray(0, bytesRead).includes(COMPACT_MARK)) {
        scanned.set(record.cliSessionId, true);
        return true;
      }
      position += bytesRead;
      scanned.set(record.cliSessionId, position);
      if (bytesRead < buffer.length) break;
      position -= COMPACT_MARK.length;
    }
    return false;
  } finally {
    await file.close();
  }
}

async function selectDesktopHelper(
  records: readonly ClaudeDesktopRecord[],
  live: readonly ClaudeLiveSession[],
  deps: ClaudeDesktopAdapterDeps,
  target?: RemoteControlTarget
) {
  const failed = failedDesktopHelpers.get(deps);
  const eligible = records.filter((record) => !failed?.has(record.sessionId));
  const helpers = eligible.filter(
    (record): record is RcToggle['record'] =>
      isCurrentHelper(record) && !record.isArchived && !!record.cliSessionId
  );
  const stale = await Promise.all(helpers.map((record) => compacted(record, deps)));
  const retired = helpers.filter((_, index) => stale[index]);
  const usable = eligible.filter((record) => !retired.includes(record as RcToggle['record']));
  const hasSlot = hasHelperSlot(usable, live, deps.processCap, target);
  const desktop = live.filter((session) => session.owner === 'desktop');
  const fallback = !findRcToggle(usable, desktop)?.live
    ? findRcToggle(
        retired.filter((record) => isDesktopLive(record.cliSessionId, desktop)),
        desktop
      )?.record
    : undefined;
  const reuse = !hasSlot || helperOpenCoolingDown(deps) ? fallback : undefined;
  return { usable, retired, hasSlot, fallback, reuse };
}

async function recordsForDesktopSlot(
  records: readonly ClaudeDesktopRecord[],
  live: readonly ClaudeLiveSession[],
  deps: ClaudeDesktopAdapterDeps,
  target: RemoteControlTarget
) {
  const { usable, reuse, hasSlot } = await selectDesktopHelper(records, live, deps, target);
  const helper = reuse ?? (!hasSlot ? findIdleHelper(records, live) : undefined);
  return helper && !usable.includes(helper) ? [...usable, helper] : usable;
}

function helperOpenCoolingDown(deps: ClaudeDesktopAdapterDeps): boolean {
  const failedAt = failedOpens.get(deps);
  return failedAt !== undefined && deps.now() - failedAt < HELPER_OPEN_RETRY_MS;
}

const rebriefingHelpers = new WeakMap<ClaudeDesktopAdapterDeps, Promise<OpenHelper>>();

async function rebriefHelper(
  helper: RcToggle['record'],
  live: readonly ClaudeLiveSession[],
  deps: ClaudeDesktopAdapterDeps,
  context?: WorkCallContext
): Promise<OpenHelper> {
  const ready = readyHelper(helper, live, deps);
  return 'reason' in ready ? ready : briefHelper(ready.value, deps, context);
}

async function briefHelper(
  ready: ReadyHelper,
  deps: ClaudeDesktopAdapterDeps,
  context?: WorkCallContext
): Promise<OpenHelper> {
  const pending = rebriefingHelpers.get(deps);
  if (pending) return pending;
  const preparing = (async (): Promise<OpenHelper> => {
    const sent = await sendClaudeMessage(
      ready.record,
      ready.liveSessions,
      CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF,
      deps,
      context
    );
    if (!sent.ok) return { reason: sent };
    const rows = await awaitClaudeReceiptTurn(ready.record, sent.value.receipt, deps);
    const last = rows.at(-1);
    if (last?.type === 'assistant' && last.message?.stop_reason === 'end_turn')
      return { value: ready };
    return {
      reason: reject(
        'not_delivered',
        'The Claude Desktop helper did not acknowledge its current instructions.'
      ),
    };
  })();
  rebriefingHelpers.set(deps, preparing);
  try {
    return await preparing;
  } finally {
    rebriefingHelpers.delete(deps);
  }
}

async function archiveRetired(
  opened: OpenHelper,
  retired: readonly RcToggle['record'][],
  deps: ClaudeDesktopAdapterDeps,
  context?: WorkCallContext
): Promise<OpenHelper> {
  if ('reason' in opened) return opened;
  const requests = archiveRequests.get(deps) ?? new Map<string, number>();
  archiveRequests.set(deps, requests);
  for (const old of retired) {
    if (old.sessionId === opened.value.record.sessionId) continue;
    const at = requests.get(old.sessionId);
    if (at !== undefined && deps.now() - at < HELPER_ARCHIVE_RESEND_MS) continue;
    requests.set(old.sessionId, deps.now());
    const sent = await sendHelperArchiveRequest(opened.value, old, deps, context);
    if (!sent.ok) {
      requests.delete(old.sessionId);
      log.warn(`Archive of retired ${old.title} ${old.sessionId} not sent: ${sent.detail}`);
    }
  }
  return opened;
}

async function openUsableHelper(
  records: readonly ClaudeDesktopRecord[],
  liveSessions: readonly ClaudeLiveSession[],
  deps: ClaudeDesktopAdapterDeps,
  context?: WorkCallContext,
  target?: RemoteControlTarget
): Promise<OpenHelper> {
  const found = findRcToggle(records, liveSessions);
  if (found?.live) return readyHelper(found.record, liveSessions, deps);
  const pending = openingHelpers.get(deps);
  if (pending) return pending;
  if (helperOpenCoolingDown(deps))
    return {
      reason: reject(
        'not_delivered',
        'Claude Code Desktop could not open its helper recently; HyperNeo tries again after ten minutes.'
      ),
    };
  const preparing = (async (): Promise<OpenHelper> => {
    const current = await loadClaudeDesktopRecords(deps, new Map());
    const live = await probeLiveClaudeSessions(deps);
    if ('reason' in live) return live;
    const { usable, fallback, reuse } = await selectDesktopHelper(
      current,
      live.value,
      deps,
      target
    );
    if (reuse) return rebriefHelper(reuse, live.value, deps, context);
    const opened = await openHelper(usable, live.value, deps);
    if ('value' in opened || opened.reason[approvalPending]) {
      failedOpens.delete(deps);
      return opened;
    }
    failedOpens.set(deps, deps.now());
    if (!fallback) return opened;
    const latest = await probeLiveClaudeSessions(deps);
    if ('reason' in latest) return latest;
    if (!isDesktopLive(fallback.cliSessionId, latest.value)) return opened;
    return rebriefHelper(fallback, latest.value, deps, context);
  })();
  openingHelpers.set(deps, preparing);
  try {
    return await preparing;
  } finally {
    openingHelpers.delete(deps);
  }
}

function hasHelperSlot(
  records: readonly ClaudeDesktopRecord[],
  live: readonly ClaudeLiveSession[],
  cap: number | undefined,
  target?: RemoteControlTarget
): boolean {
  if (cap === undefined) return true;
  const { held, helperRuns, targetRuns } = desktopSlots(target, records, live);
  return helperRuns || held.length + 1 + Number(!!target && !targetRuns) <= cap;
}

export async function openCurrentDesktopHelper(
  deps: ClaudeDesktopAdapterDeps,
  failedSessionId?: string,
  context?: WorkCallContext,
  purpose: 'wake' | 'lifecycle' = 'wake',
  target?: RemoteControlTarget
): Promise<OpenHelper> {
  await checkHelperRules(deps);
  const failed = failedDesktopHelpers.get(deps) ?? new Set<string>();
  if (failedSessionId) failed.add(failedSessionId);
  failedDesktopHelpers.set(deps, failed);
  const records = await loadClaudeDesktopRecords(deps, new Map());
  const live = await probeLiveClaudeSessions(deps);
  if ('reason' in live) return live;
  const { usable, retired, hasSlot, reuse } = await selectDesktopHelper(
    records,
    live.value,
    deps,
    target
  );
  if (reuse) return rebriefHelper(reuse, live.value, deps, context);
  const idle =
    !hasSlot && (purpose === 'lifecycle' || target) && findIdleHelper(records, live.value);
  if (idle) return useIdleLifecycleHelper(idle, live.value, deps, context);
  if (purpose === 'wake' && !hasSlot) {
    return {
      reason: reject(
        'not_delivered',
        'Claude Desktop has no free slot for a helper. Close a Desktop session or turn off its Remote Control, then try again.'
      ),
    };
  }
  const opened = await openUsableHelper(usable, live.value, deps, context, target);
  if ('value' in opened && (await compacted(opened.value.record, deps))) return opened;
  const stale = records.filter(
    (record): record is RcToggle['record'] =>
      !record.isArchived &&
      !!record.cliSessionId &&
      isDesktopHelper(record) &&
      (!isCurrentHelper(record) || failed.has(record.sessionId) || pinnedHelper(record))
  );
  return archiveRetired(opened, [...retired, ...stale], deps, context);
}

function findIdleHelper(
  records: readonly ClaudeDesktopRecord[],
  liveSessions: readonly ClaudeLiveSession[]
): RcToggle['record'] | undefined {
  const idle = new Set(
    liveSessions
      .filter((session) => session.owner === 'desktop' && session.status === 'idle')
      .map((session) => session.sessionId)
  );
  return records
    .filter(
      (record): record is RcToggle['record'] =>
        isDesktopHelper(record) && !record.isArchived && idle.has(record.cliSessionId ?? '')
    )
    .sort(
      (a, b) =>
        Number(isCurrentHelper(b)) - Number(isCurrentHelper(a)) ||
        b.lastActivityAt - a.lastActivityAt
    )[0];
}

async function openLifecycleHelper(
  deps: ClaudeDesktopAdapterDeps,
  context?: WorkCallContext
): Promise<OpenHelper> {
  const opened = await openCurrentDesktopHelper(deps, undefined, context, 'lifecycle');
  if ('value' in opened) return opened;
  const live = await probeLiveClaudeSessions(deps);
  if ('reason' in live) return opened;
  const record = findIdleHelper(await loadClaudeDesktopRecords(deps, new Map()), live.value);
  if (!record) return opened;
  return useIdleLifecycleHelper(record, live.value, deps, context);
}

async function useIdleLifecycleHelper(
  record: RcToggle['record'],
  liveSessions: readonly ClaudeLiveSession[],
  deps: ClaudeDesktopAdapterDeps,
  context?: WorkCallContext
): Promise<OpenHelper> {
  const ready = { record, liveSessions };
  return isCurrentHelper(record) && !(await compacted(record, deps))
    ? { value: ready }
    : briefHelper(ready, deps, context);
}

async function openHelper(
  records: readonly ClaudeDesktopRecord[],
  liveSessions: readonly ClaudeLiveSession[],
  deps: ClaudeDesktopAdapterDeps
): Promise<OpenHelper> {
  const found = findRcToggle(records, liveSessions);
  if (found?.live) return readyHelper(found.record, liveSessions, deps);
  const candidate = createdHelpers.get(deps);
  const kept = candidate && !pinnedHelper(candidate) ? candidate : undefined;
  const made = found ? { value: found.record } : kept ? { value: kept } : await createHelper(deps);
  if ('reason' in made) return made;
  const record = made.value;
  createdHelpers.set(deps, record);
  try {
    const imported = await importClaudeDesktopSession(
      record.cliSessionId,
      record.cwd ?? record.originCwd ?? deps.helperDir,
      deps
    );
    if (!imported.ok) return { reason: imported };
    Object.assign(record, imported.value);
  } catch (error) {
    return {
      reason: reject('not_delivered', error instanceof Error ? error.message : String(error)),
    };
  }
  const live = await waitUntilLive(record.cliSessionId, deps);
  if (!live) {
    if (deps.processCap !== undefined && hasHelperSlot(records, liveSessions, deps.processCap)) {
      failedDesktopHelpers.get(deps)?.add(record.sessionId);
      createdHelpers.delete(deps);
      return {
        reason: reject(
          'not_delivered',
          `Claude Code Desktop did not open ${record.title} although it has a free slot. HyperNeo replaces this helper on the next try.`
        ),
      };
    }
    return {
      reason: reject(
        'not_delivered',
        `Claude Code Desktop did not open ${record.title}. Desktop may be at its process cap. The helper was retained for reuse; no replacement was created.`
      ),
    };
  }
  createdHelpers.delete(deps);
  return readyHelper(record, live, deps);
}

export const runClaudeDesktopWake = (superpipe({})('claude-desktop-native-wake') as PipelineAPI)
  .input(['target', 'message', 'deps', 'context'])
  .pipe(
    (target: RemoteControlTarget) => ({
      adapter: 'claude-desktop',
      id: target.sessionId,
    }),
    'target',
    'ref'
  )
  .pipe(
    (deps: ClaudeDesktopAdapterDeps) => loadClaudeDesktopRecords(deps, new Map()),
    'deps',
    'records'
  )
  .pipe(requireClaudeRecord, ['ref', 'records'], 'result:outcome')
  .pipe(requireOpenClaudeRecord, 'outcome', 'result:outcome')
  .pipe((record: RcToggle['record']) => record, 'outcome', 'record')
  .pipe(probeLiveClaudeSessions, 'deps', 'result:outcome')
  .pipe((live: readonly ClaudeLiveSession[]) => live, 'outcome', 'liveSessions')
  .pipe(sendClaudeMessage, ['record', 'liveSessions', 'message', 'deps', 'context'], 'outcome')
  .pipe(withRemoteControl, ['outcome', 'record', 'deps'], 'outcome')
  .endAsync('outcome') as (
  target: RemoteControlTarget,
  message: string,
  deps: ClaudeDesktopAdapterDeps,
  context?: WorkCallContext
) => Promise<Result<WorkDelivery>>;

export function sendRcToggleRequest(
  rcToggle: {
    record: RcToggle['record'];
    liveSessions: readonly ClaudeLiveSession[];
  },
  target: RemoteControlTarget,
  deps: ClaudeDesktopAdapterDeps,
  context?: WorkCallContext
): Promise<Result<WorkDelivery>> {
  const message = fillPrompt(CLAUDE_RC_TOGGLE_REQUEST, {
    sessionId: target.sessionId,
    title: target.title,
  });
  return sendClaudeMessage(rcToggle.record, rcToggle.liveSessions, message, deps, context);
}

export function requireNoOutsideTurn(
  target: RemoteControlTarget,
  records: readonly ClaudeDesktopRecord[],
  liveSessions: readonly ClaudeLiveSession[]
): { value: readonly ClaudeLiveSession[] } | { reason: Rejected } {
  const cliSessionId = records.find(
    (record) => record.sessionId === target.sessionId
  )?.cliSessionId;
  const live = liveSessions.find((session) => session.sessionId === cliSessionId);
  return live?.pid && live.owner !== 'desktop'
    ? {
        reason: reject(
          'not_delivered',
          `${target.title} is running a turn outside Claude Desktop, and Desktop turns Remote Control on only for sessions it runs. Ask again once this turn ends.`
        ),
      }
    : { value: liveSessions };
}

const pendingWakes = new WeakMap<ClaudeDesktopAdapterDeps, Promise<void>>();

async function relayWake(
  target: RemoteControlTarget,
  deps: ClaudeDesktopAdapterDeps,
  context: WorkCallContext | undefined,
  sendLimit: 1 | 2,
  prepared?: ReadyHelper
): Promise<OpenHelper> {
  const message = fillPrompt(CLAUDE_DESKTOP_WAKE_REQUEST, {
    request: JSON.stringify({ session_id: target.sessionId, message: CLAUDE_RC_ACTIVATE }),
  });
  let failedSessionId: string | undefined;
  for (let attempt = 0; attempt < sendLimit; attempt++) {
    const opened =
      prepared && attempt === 0
        ? { value: prepared }
        : await openCurrentDesktopHelper(deps, failedSessionId, context, 'wake', target);
    if ('reason' in opened) return opened;
    const { record: helper } = opened.value;
    const records = await loadClaudeDesktopRecords(deps, new Map());
    const live = await probeLiveClaudeSessions(deps);
    if ('reason' in live) return live;
    const own = requireNoOutsideTurn(target, records, live.value);
    if ('reason' in own) return own;
    const cliSessionId = records.find(
      ({ sessionId }) => sessionId === target.sessionId
    )?.cliSessionId;
    const ready = readyHelper(helper, live.value, deps);
    if ('reason' in ready) return ready;
    if (!cliSessionId || isDesktopLive(cliSessionId, live.value)) return ready;
    const sent = await sendClaudeMessage(helper, live.value, message, deps, context);
    if (!sent.ok && sent.reason !== 'not_delivered') return { reason: sent };
    const running = await waitUntilLive(cliSessionId, deps);
    if (running) {
      const owned = requireNoOutsideTurn(target, records, running);
      if ('reason' in owned) return owned;
      return readyHelper(helper, running, deps);
    }
    const latest = await probeLiveClaudeSessions(deps);
    if ('reason' in latest) return latest;
    const waiting = readyHelper(helper, latest.value, deps);
    if ('reason' in waiting && waiting.reason[approvalPending]) return waiting;
    failedSessionId = helper.sessionId;
    if (attempt + 1 === sendLimit) {
      failedDesktopHelpers.get(deps)?.add(failedSessionId);
      if (!sent.ok) return { reason: sent };
    }
  }
  return {
    reason: reject(
      'not_delivered',
      `The Claude Desktop helper was asked ${sendLimit === 1 ? 'once' : 'twice'} to start ${target.title}, but Desktop does not run it yet.`
    ),
  };
}

function isDesktopLive(cliSessionId: string, live: readonly ClaudeLiveSession[]): boolean {
  return live.some((session) => session.sessionId === cliSessionId && session.owner === 'desktop');
}

async function runInDesktop(
  target: RemoteControlTarget,
  deps: ClaudeDesktopAdapterDeps,
  context?: WorkCallContext,
  sendLimit: 1 | 2 = 2,
  prepared?: ReadyHelper
) {
  const previous = pendingWakes.get(deps) ?? Promise.resolve();
  const wake = previous.then(() => relayWake(target, deps, context, sendLimit, prepared));
  const pending = wake.then(
    () => {},
    () => {}
  );
  pendingWakes.set(deps, pending);
  try {
    return await wake;
  } finally {
    if (pendingWakes.get(deps) === pending) pendingWakes.delete(deps);
  }
}

type SlotWorker = Awaited<ReturnType<NonNullable<ClaudeDesktopAdapterDeps['slotWorkers']>>>[number];

const lastSeen = (record: ClaudeDesktopRecord, followed: ReadonlyMap<string, number>) =>
  Math.max(record.lastActivityAt, record.lastFocusedAt ?? 0, followed.get(record.sessionId) ?? 0);

function holdsDesktopSlot(record: ClaudeDesktopRecord | undefined, session: ClaudeLiveSession) {
  return session.status !== 'idle' || !record || pinnedHelper(record) || !!claudeRemoteLink(record);
}

function finishedSlot(
  record: ClaudeDesktopRecord | undefined,
  session: ClaudeLiveSession | undefined,
  followed: ReadonlyMap<string, number>,
  now: number
): record is ClaudeDesktopRecord {
  return (
    !!record &&
    !record.isArchived &&
    session?.owner === 'desktop' &&
    session.status === 'idle' &&
    !!claudeRemoteLink(record) &&
    !isDesktopHelper(record) &&
    now - lastSeen(record, followed) >= SLOT_RECENT_MS
  );
}

async function isFinishedWorker(
  record: ClaudeDesktopRecord,
  workers: readonly SlotWorker[],
  deps: ClaudeDesktopAdapterDeps
): Promise<boolean> {
  if (!workers.some(({ id, released, named }) => id === record.sessionId && released && !named))
    return false;
  return (await readClaudeTranscript(record, deps, 0))?.humanInputSince === false;
}

async function readSlotWorkers(
  records: readonly ClaudeDesktopRecord[],
  live: readonly ClaudeLiveSession[],
  deps: ClaudeDesktopAdapterDeps
): Promise<SlotWorker[]> {
  const workers = deps.processCap ? ((await deps.slotWorkers?.()) ?? []) : [];
  if (!workers.length) return [];
  const followed = followedAt.get(deps) ?? new Map();
  const now = deps.now();
  const eligible = await Promise.all(
    live.map(async (session) => {
      const record = records.find(({ cliSessionId }) => cliSessionId === session.sessionId);
      return finishedSlot(record, session, followed, now) &&
        (await isFinishedWorker(record, workers, deps))
        ? record.sessionId
        : undefined;
    })
  );
  return workers.filter(({ id }) => eligible.includes(id));
}

function desktopSlots(
  target: RemoteControlTarget | undefined,
  records: readonly ClaudeDesktopRecord[],
  liveSessions: readonly ClaudeLiveSession[],
  allowLifecycleHelper = false
) {
  const desktop = liveSessions.filter((session) => session.owner === 'desktop');
  const running = desktop.map((session) => ({
    session,
    record: records.find((record) => record.cliSessionId === session.sessionId),
  }));
  const current = findRcToggle(records, desktop);
  const helper = current?.live
    ? current.record
    : allowLifecycleHelper
      ? findIdleHelper(records, desktop)
      : undefined;
  const targetRuns =
    !!target && running.some(({ record }) => record?.sessionId === target.sessionId);
  const helperRuns = !!helper;
  const held = running.filter(
    ({ session, record }) =>
      (!!target && record?.sessionId === target.sessionId) ||
      (!!helper && record === helper) ||
      holdsDesktopSlot(record, session)
  );
  return { held, targetRuns, helperRuns };
}

export function planDesktopSlot(
  target: RemoteControlTarget,
  records: readonly ClaudeDesktopRecord[],
  liveSessions: readonly ClaudeLiveSession[],
  workers: readonly SlotWorker[],
  followed: ReadonlyMap<string, number>,
  now: number,
  cap: number | undefined
): { value: RemoteControlTarget[] } | { reason: Rejected } {
  const { held, targetRuns, helperRuns } = desktopSlots(target, records, liveSessions, true);
  const needed = Number(!helperRuns) + Number(!targetRuns);
  const short = cap === undefined ? 0 : needed - (cap - held.length);
  if (short <= 0) return { value: [] };
  const finished = held.flatMap(({ session, record }) => {
    const worker = workers.find((candidate) => candidate.id === record?.sessionId);
    return worker?.released && !worker.named && finishedSlot(record, session, followed, now)
      ? [record]
      : [];
  });
  const free = finished
    .filter((record) => !remoteControlKeptOn(record))
    .sort((a, b) => lastSeen(a, followed) - lastSeen(b, followed))
    .slice(0, short);
  if (helperRuns && free.length === short)
    return {
      value: free.map(({ sessionId, title }) => ({ sessionId, title })),
    };
  const names = held.map(
    ({ session, record }) => record?.title ?? session.name ?? session.sessionId
  );
  const keptOn = finished.filter(remoteControlKeptOn).map(({ title }) => title);
  const closable = keptOn.length
    ? ` Finished workers with Remote Control on, which only you can close: ${keptOn.join(', ')}.`
    : '';
  return {
    reason: reject(
      'not_delivered',
      `Claude Desktop runs at most ${cap} sessions and has no free slot for ${target.title}. ${helperRuns ? 'HyperNeo could not find enough released workers eligible for archive.' : `${HELPER_NAME} is not running to free one.`} Sessions holding slots: ${names.join(', ')}.${closable} Close a session in Claude Desktop, then ask again.`
    ),
  };
}

function remoteControlRecord(
  target: RemoteControlTarget,
  records: readonly ClaudeDesktopRecord[]
): { value: RcToggle['record'] } | { state: 'off' } | { reason: Rejected } {
  const found = requireClaudeRecord({ adapter: 'claude-desktop', id: target.sessionId }, records);
  if ('reason' in found) return found;
  const opened = requireOpenClaudeRecord(found.value);
  if ('reason' in opened) return opened;
  return isDesktopHelper(opened.value) || opened.value.remoteControlUserEnabled === false
    ? { state: 'off' }
    : opened;
}

export function planClaudeRemoteControl(
  target: RemoteControlTarget,
  records: readonly ClaudeDesktopRecord[],
  liveSessions: readonly ClaudeLiveSession[],
  workers: readonly SlotWorker[],
  followed: ReadonlyMap<string, number>,
  now: number,
  cap?: number
): { state: 'off' } | { reason: Rejected } | { freeSlots: RemoteControlTarget[]; wake: boolean } {
  const found = remoteControlRecord(target, records);
  if (!('value' in found)) return found;
  const record = found.value;
  target = { ...target, title: record.title };
  const owner = requireNoOutsideTurn(target, records, liveSessions);
  if ('reason' in owner) return { reason: reject('busy', owner.reason.detail) };
  const slots = planDesktopSlot(target, records, liveSessions, workers, followed, now, cap);
  if ('reason' in slots) return { reason: reject('busy', slots.reason.detail) };
  return { freeSlots: slots.value, wake: !isDesktopLive(record.cliSessionId, liveSessions) };
}

const NATIVE_READ_DELAYS_MS = [5_000, 20_000];

export function nextClaudeRemoteControlStep(
  read: ClaudeRemoteControlRead,
  switched: ClaudeRemoteControlSwitch | undefined,
  readsAfterSwitch: number
): { state: 'on' | 'connecting' | 'refused' } | { action: 'enable' } | { readAfterMs: number } {
  if (read === 'on') return { state: 'on' };
  if (switched === 'refused') return { state: 'refused' };
  if (switched === undefined)
    return read === 'off' ? { action: 'enable' } : { state: 'connecting' };
  const readAfterMs = NATIVE_READ_DELAYS_MS[readsAfterSwitch];
  return readAfterMs === undefined ? { state: 'connecting' } : { readAfterMs };
}

async function awaitRecord(
  sessionId: string,
  done: (record: ClaudeDesktopRecord) => boolean | Promise<boolean>,
  deps: ClaudeDesktopAdapterDeps
): Promise<boolean> {
  for (let poll = 0; poll < SLOT_POLLS; poll++) {
    const records = await loadClaudeDesktopRecords(deps, new Map());
    const record = records.find((candidate) => candidate.sessionId === sessionId);
    if (record && (await done(record))) return true;
    await deps.sleep(2_000);
  }
  return false;
}

async function freeDesktopSlots(
  free: readonly RemoteControlTarget[],
  deps: ClaudeDesktopAdapterDeps,
  context?: WorkCallContext
): Promise<{ value: { helper?: ReadyHelper } } | { reason: HelperRejection }> {
  if (!free.length) return { value: {} };
  const helper = await openLifecycleHelper(deps, context);
  if ('reason' in helper) return helper;
  for (const target of free) {
    const fresh = (await loadClaudeDesktopRecords(deps, new Map())).find(
      (record) => record.sessionId === target.sessionId
    );
    const live = await deps.liveSessions().catch((): readonly ClaudeLiveSession[] => []);
    const session = live.find((candidate) => candidate.sessionId === fresh?.cliSessionId);
    if (
      !finishedSlot(fresh, session, followedAt.get(deps) ?? new Map(), deps.now()) ||
      remoteControlKeptOn(fresh) ||
      !(await isFinishedWorker(fresh, (await deps.slotWorkers?.()) ?? [], deps))
    )
      return { reason: reject('busy', `${target.title} is no longer eligible for archive.`) };
    const sent = await sendHelperArchiveRequest(helper.value, target, deps, context);
    if (!sent.ok) return { reason: sent };
    const freed = await awaitRecord(target.sessionId, (record) => !!record.isArchived, deps);
    if (!freed)
      return {
        reason: reject(
          'busy',
          `${HELPER_NAME} was asked to archive ${target.title} to free a Claude Desktop slot, but Desktop has not done it yet.`
        ),
      };
  }
  const live = await probeLiveClaudeSessions(deps);
  if ('reason' in live) return live;
  const ready = readyHelper(helper.value.record, live.value, deps);
  return 'reason' in ready ? ready : { value: { helper: ready.value } };
}

type EnsuredRemoteControl =
  | { state: 'on'; delivered: boolean; url: string }
  | { state: 'off'; delivered: false }
  | HelperRejection;

async function ensureNativeRemoteControl(
  plan: ReturnType<typeof planClaudeRemoteControl>,
  target: RemoteControlTarget,
  deps: ClaudeDesktopAdapterDeps,
  context?: WorkCallContext
): Promise<EnsuredRemoteControl> {
  if ('state' in plan) return { state: plan.state, delivered: false };
  if ('reason' in plan) return plan.reason;
  const freed = await freeDesktopSlots(plan.freeSlots, deps, context);
  if ('reason' in freed) return freed.reason;
  const { helper } = freed.value;
  const ready = plan.wake
    ? await runInDesktop(target, deps, context, 1, helper)
    : helper
      ? { value: helper }
      : await openCurrentDesktopHelper(deps, undefined, context, 'wake', target);
  if ('reason' in ready) return ready.reason;

  const { record, liveSessions } = ready.value;
  const read = () =>
    probeClaudeRemoteControl(record, liveSessions, target.sessionId, deps, context);
  let native = await read();
  let switched: ClaudeRemoteControlSwitch | undefined;
  let delivered = false;
  let reads = 0;
  for (;;) {
    if (typeof native !== 'string' || native === 'unavailable' || switched === 'unavailable') {
      const latest = await probeLiveClaudeSessions(deps);
      if ('reason' in latest) return latest.reason;
      const currentHelper = readyHelper(record, latest.value, deps);
      if ('reason' in currentHelper) return currentHelper.reason;
      if (typeof native !== 'string') return native;
    }
    const next = nextClaudeRemoteControlStep(native, switched, reads);
    if ('state' in next) {
      if (next.state === 'refused')
        return reject(
          'not_delivered',
          'Claude Desktop refused Remote Control because the session is inactive.'
        );
      if (next.state === 'connecting')
        return reject(
          'not_delivered',
          switched === undefined
            ? 'The Claude Desktop helper did not confirm the current Remote Control state.'
            : 'Claude Desktop did not confirm that Remote Control turned on.'
        );
      const current = (await loadClaudeDesktopRecords(deps, new Map())).find(
        ({ sessionId }) => sessionId === target.sessionId
      );
      const url = current && !current.isArchived && claudeRemoteLink(current);
      return url
        ? { state: 'on', url, delivered }
        : reject(
            'not_delivered',
            'Claude Desktop reports Remote Control on but has no current bridge link.'
          );
    }
    if ('action' in next) {
      const sent = await sendRcToggleRequest(ready.value, target, deps, context);
      if (!sent.ok) return sent;
      delivered = sent.value.delivered;
      switched = await awaitClaudeRemoteControlSwitch(sent, record, target.sessionId, deps);
      if (switched === 'permission_denied')
        return reject(
          'not_delivered',
          "Claude's auto mode denied the request to turn on Remote Control. You can allow set_remote_control in Claude's permission settings or turn Remote Control on in Claude Desktop."
        );
    } else {
      await deps.sleep(next.readAfterMs);
      native = await read();
      reads++;
    }
  }
}

async function probeRunningSessions(deps: ClaudeDesktopAdapterDeps) {
  const [live, current] = await Promise.all([
    probeLiveClaudeSessions(deps),
    deps.liveSessionsCurrent?.().catch((): readonly ClaudeLiveSession[] => []),
  ]);
  return { live, current: current ?? [] };
}

function runningDesktopSession(
  target: RemoteControlTarget,
  records: readonly ClaudeDesktopRecord[],
  current: readonly ClaudeLiveSession[]
): ClaudeSessionIdentity | undefined {
  const found = remoteControlRecord(target, records);
  if (!('value' in found)) return undefined;
  const running = requireClaudePeerOwner(found.value.cliSessionId, current);
  return 'value' in running && running.value.owner === 'desktop' ? running.value : undefined;
}

async function answerRunningLink(
  session: ClaudeSessionIdentity | undefined,
  deps: ClaudeDesktopAdapterDeps
): Promise<{ value: null } | { reason: EnsuredRemoteControl }> {
  const url = session && (await deps.runningLink?.(session));
  return url ? { reason: { state: 'on', url, delivered: false } } : { value: null };
}

export const ensureRemoteControl = (superpipe({})('claude-remote-control-ensure') as PipelineAPI)
  .input(['target', 'deps', 'cache', 'context'])
  .pipe(loadClaudeDesktopRecords, ['deps', 'cache'], 'records')
  .pipe(probeRunningSessions, 'deps', ['live', 'current'])
  .pipe(runningDesktopSession, ['target', 'records', 'current'], 'running')
  .pipe(answerRunningLink, ['running', 'deps'], 'result:outcome')
  .pipe(
    async (
      target: RemoteControlTarget,
      records: readonly ClaudeDesktopRecord[],
      live: Awaited<ReturnType<typeof probeLiveClaudeSessions>>,
      deps: ClaudeDesktopAdapterDeps,
      context: WorkCallContext | undefined
    ): Promise<EnsuredRemoteControl> => {
      const sessions = 'value' in live ? live.value : [];
      const workers = await readSlotWorkers(records, sessions, deps);
      const plan = planClaudeRemoteControl(
        target,
        await recordsForDesktopSlot(records, sessions, deps, target),
        sessions,
        workers,
        followedAt.get(deps) ?? new Map(),
        deps.now(),
        deps.processCap
      );
      return 'reason' in live && 'freeSlots' in plan
        ? live.reason
        : ensureNativeRemoteControl(plan, target, deps, context);
    },
    ['target', 'records', 'live', 'deps', 'context'],
    'outcome'
  )
  .endAsync('outcome') as typeof runClaudeRemoteControlEnsure;

const pendingEnsures = new WeakMap<
  ClaudeDesktopAdapterDeps,
  Map<string, Promise<EnsuredRemoteControl>>
>();

export function runClaudeRemoteControlEnsure(
  target: RemoteControlTarget,
  deps: ClaudeDesktopAdapterDeps,
  cache: ClaudeRecordCache,
  context?: WorkCallContext
): Promise<EnsuredRemoteControl> {
  const pending = pendingEnsures.get(deps) ?? new Map<string, Promise<EnsuredRemoteControl>>();
  const existing = pending.get(target.sessionId);
  if (existing) return existing;
  const outcome = ensureRemoteControl(target, deps, cache, context).finally(() =>
    pending.delete(target.sessionId)
  );
  pendingEnsures.set(deps, pending.set(target.sessionId, outcome));
  return outcome;
}

export async function turnRemoteControlOn(
  target: RemoteControlTarget,
  deps: ClaudeDesktopAdapterDeps,
  context?: WorkCallContext,
  prepared?: ReadyHelper
): Promise<Result<{ delivered: boolean }>> {
  for (let attempt = 0; attempt < RC_ON_ATTEMPTS; attempt++) {
    const records = await loadClaudeDesktopRecords(deps, new Map());
    const live = await probeLiveClaudeSessions(deps);
    if ('reason' in live) return live.reason;
    const own = requireNoOutsideTurn(target, records, live.value);
    if ('reason' in own) return own.reason;
    const running = await runInDesktop(
      target,
      deps,
      context,
      2,
      attempt === 0 ? prepared : undefined
    );
    if ('reason' in running) return running.reason;
    const sent = await sendRcToggleRequest(running.value, target, deps, context);
    if (!sent.ok) return sent;
    const on = await awaitRecord(target.sessionId, (record) => !!claudeRemoteLink(record), deps);
    if (on) return { ok: true, value: { delivered: true } };
  }
  return reject(
    'not_delivered',
    `${HELPER_NAME} was asked ${RC_ON_ATTEMPTS} times to turn Remote Control on for ${target.title}, but Claude Desktop still shows it off.`
  );
}

export const runClaudeRemoteControlRequest = (
  superpipe({})('claude-remote-control-request') as PipelineAPI
)
  .input(['target', 'deps', 'cache', 'context'])
  .pipe(loadClaudeDesktopRecords, ['deps', 'cache'], 'records')
  .pipe(requireDisconnectedTarget, ['target', 'records'], 'result:outcome')
  .pipe(probeLiveClaudeSessions, 'deps', 'result:outcome')
  .pipe(requireNoOutsideTurn, ['target', 'records', 'outcome'], 'result:outcome')
  .pipe((live: readonly ClaudeLiveSession[]) => live, 'outcome', 'probed')
  .pipe(readSlotWorkers, ['records', 'probed', 'deps'], 'workers')
  .pipe(recordsForDesktopSlot, ['records', 'probed', 'deps', 'target'], 'planRecords')
  .pipe(
    (
      target: RemoteControlTarget,
      records: readonly ClaudeDesktopRecord[],
      probed: readonly ClaudeLiveSession[],
      workers: readonly SlotWorker[],
      deps: ClaudeDesktopAdapterDeps
    ) =>
      planDesktopSlot(
        target,
        records,
        probed,
        workers,
        followedAt.get(deps) ?? new Map(),
        deps.now(),
        deps.processCap
      ),
    ['target', 'planRecords', 'probed', 'workers', 'deps'],
    'result:outcome'
  )
  .pipe(freeDesktopSlots, ['outcome', 'deps', 'context'], 'result:outcome')
  .pipe(
    (
      target: RemoteControlTarget,
      deps: ClaudeDesktopAdapterDeps,
      context: WorkCallContext | undefined,
      freed: { helper?: ReadyHelper }
    ) => turnRemoteControlOn(target, deps, context, freed.helper),
    ['target', 'deps', 'context', 'outcome'],
    'outcome'
  )
  .endAsync('outcome') as (
  target: RemoteControlTarget,
  deps: ClaudeDesktopAdapterDeps,
  cache: ClaudeRecordCache,
  context?: WorkCallContext
) => Promise<Result<{ delivered: boolean }>>;

export function admitArchiveRequest(
  target: RemoteControlTarget,
  deps: ClaudeDesktopAdapterDeps
): Gate<RemoteControlTarget> {
  if (
    isDesktopHelper({ title: target.title, cliSessionId: target.sessionId.slice('local_'.length) })
  )
    return {
      reason: reject('unsupported', `${HELPER_NAME} never archives itself.`),
    };
  const at = archiveRequests.get(deps)?.get(target.sessionId);
  return at !== undefined && deps.now() - at < HELPER_ARCHIVE_RESEND_MS
    ? {
        reason: reject(
          'not_delivered',
          `${HELPER_NAME} was asked to archive ${target.title}; waiting for Claude Desktop to archive it.`
        ),
      }
    : { value: target };
}

export function sendHelperArchiveRequest(
  helper: {
    record: RcToggle['record'];
    liveSessions: readonly ClaudeLiveSession[];
  },
  target: RemoteControlTarget,
  deps: ClaudeDesktopAdapterDeps,
  context?: WorkCallContext
): Promise<Result<WorkDelivery>> {
  const message = fillPrompt(CLAUDE_DESKTOP_HELPER_ARCHIVE_REQUEST, {
    sessionId: target.sessionId,
    title: target.title,
  });
  return sendClaudeMessage(helper.record, helper.liveSessions, message, deps, context);
}

export async function awaitAppArchive(
  sent: Result<WorkDelivery>,
  target: RemoteControlTarget,
  deps: ClaudeDesktopAdapterDeps
): Promise<Result<{ archived: true }>> {
  if (!sent.ok) return sent;
  const requests = archiveRequests.get(deps) ?? new Map<string, number>();
  archiveRequests.set(deps, requests.set(target.sessionId, deps.now()));
  const archived = await awaitRecord(
    target.sessionId,
    (record) => !!record.isArchived && !!record.archiveSetAtMs,
    deps
  );
  if (archived) return { ok: true, value: { archived: true } };
  return reject(
    'not_delivered',
    `${HELPER_NAME} was asked to archive ${target.title}; Claude Desktop did not confirm it in time.`
  );
}

export const runClaudeHelperArchive = (
  superpipe({})('claude-desktop-helper-archive') as PipelineAPI
)
  .input(['target', 'deps', 'checkInput'])
  .pipe(admitArchiveRequest, ['target', 'deps'], 'result:outcome')
  .pipe(openLifecycleHelper, 'deps', 'result:outcome')
  .pipe(
    async (helper: ReadyHelper, checkInput?: ArchiveInputCheck) => {
      const refused = await checkInput?.();
      return refused ? { reason: refused } : { value: helper };
    },
    ['outcome', 'checkInput'],
    'result:outcome'
  )
  .pipe(sendHelperArchiveRequest, ['outcome', 'target', 'deps'], 'outcome')
  .pipe(awaitAppArchive, ['outcome', 'target', 'deps'], 'outcome')
  .endAsync('outcome') as (
  target: RemoteControlTarget,
  deps: ClaudeDesktopAdapterDeps,
  checkInput?: ArchiveInputCheck
) => Promise<Result<{ archived: true }>>;

export function sendHelperUnarchiveRequest(
  helper: {
    record: RcToggle['record'];
    liveSessions: readonly ClaudeLiveSession[];
  },
  target: RemoteControlTarget,
  deps: ClaudeDesktopAdapterDeps
): Promise<Result<WorkDelivery>> {
  const message = fillPrompt(CLAUDE_DESKTOP_HELPER_UNARCHIVE_REQUEST, {
    sessionId: target.sessionId,
    title: target.title,
  });
  return sendClaudeMessage(helper.record, helper.liveSessions, message, deps);
}

export async function awaitAppUnarchive(
  sent: Result<WorkDelivery>,
  target: RemoteControlTarget,
  deps: ClaudeDesktopAdapterDeps
): Promise<Result<{ unarchived: true }>> {
  if (!sent.ok) return sent;
  if (await awaitRecord(target.sessionId, (record) => !record.isArchived, deps))
    return { ok: true, value: { unarchived: true } };
  return reject(
    'not_delivered',
    `${HELPER_NAME} was asked to unarchive ${target.title}; Claude Desktop did not reopen it in time.`
  );
}

export const runClaudeHelperUnarchive = (
  superpipe({})('claude-desktop-helper-unarchive') as PipelineAPI
)
  .input(['target', 'deps'])
  .pipe(openLifecycleHelper, 'deps', 'result:outcome')
  .pipe(sendHelperUnarchiveRequest, ['outcome', 'target', 'deps'], 'outcome')
  .pipe(awaitAppUnarchive, ['outcome', 'target', 'deps'], 'outcome')
  .endAsync('outcome') as (
  target: RemoteControlTarget,
  deps: ClaudeDesktopAdapterDeps
) => Promise<Result<{ unarchived: true }>>;

export function withClaudeRemoteControl(
  adapter: WorkAdapter,
  deps: ClaudeDesktopAdapterDeps,
  request: (
    target: RemoteControlTarget,
    deps: ClaudeDesktopAdapterDeps,
    cache: ClaudeRecordCache,
    context?: WorkCallContext
  ) => Promise<Result<RemoteControlWorkValue>> = runClaudeRemoteControlRequest,
  wake: typeof runClaudeDesktopWake = runClaudeDesktopWake
): WorkAdapter {
  const start = adapter.start;
  if (!start) return adapter;
  return {
    ...adapter,
    capabilities: [...adapter.capabilities, 'remoteControl'],
    start: async (startRequest, context) => {
      const started = await start(startRequest, context);
      if (started.ok) {
        const target = {
          sessionId: started.value.ref.id,
          title: started.value.title,
        };
        const message = startRequest.provenance
          ? withWorkerProvenance(startRequest.message, {
              model: started.value.model ?? null,
              effort: started.value.effort ?? null,
              harness: adapter.id,
            })
          : startRequest.message;
        const { adapter: harness, id } = started.value.ref;
        const delivery = await wake(
          target,
          withPlanCheckSender(message, `${harness}:${id}`),
          {
            ...deps,
            startedIdentity: async () => ({
              model: startRequest.model,
              effort: startRequest.effort,
            }),
          },
          context
        );
        if (!delivery.ok)
          return {
            ...delivery,
            detail: `${delivery.detail} Retained imported session ${JSON.stringify(started.value.ref)}. Open ${started.value.link ?? started.value.ref.id} and inspect work.status before sending again; native delivery may still arrive.`,
          };
        const status = await adapter.status?.(started.value.ref);
        if (status?.ok) {
          const {
            status: state,
            waitingFor,
            permissionMode,
            lastActivityAt,
            watchHint,
          } = status.value;
          Object.assign(started.value, {
            status: state,
            waitingFor,
            permissionMode,
            lastActivityAt,
            watchHint,
          });
        }
        started.value.receipt = delivery.value.receipt;
      }
      return started;
    },
    remoteControl: async (ref, context) => {
      const asked = await request({ sessionId: ref.id, title: ref.id }, deps, new Map(), context);
      if (asked.ok) recordFollowed(deps, ref.id);
      return asked;
    },
    send: (ref, message, context) =>
      wake({ sessionId: ref.id, title: ref.id }, message, deps, context),
    steer: (ref, message, context) =>
      wake({ sessionId: ref.id, title: ref.id }, message, deps, context),
  };
}

export function withCheckedClaudeRemoteControl(
  adapter: WorkAdapter,
  deps: ClaudeDesktopAdapterDeps,
  wake: typeof runClaudeDesktopWake = runClaudeDesktopWake,
  cleanup?: (() => Promise<void>)[],
  shutdown = new AbortController()
): WorkAdapter {
  const { signal } = shutdown;
  const states = new Map<string, { state: RemoteControlState; detail?: string }>();
  const pending = new Map<
    string,
    {
      target: RemoteControlTarget;
      context?: WorkCallContext;
    }
  >();
  const request = async (
    target: RemoteControlTarget,
    deps: ClaudeDesktopAdapterDeps,
    cache: ClaudeRecordCache,
    context?: WorkCallContext
  ): Promise<Result<RemoteControlWorkValue>> => {
    signal.throwIfAborted();
    const value = await runClaudeRemoteControlEnsure(target, deps, cache, context);
    signal.throwIfAborted();
    if ('ok' in value) {
      const { [approvalPending]: waiting, ...failure } = value;
      states.set(target.sessionId, {
        state: isRetryableRemoteControlFailure(failure.reason) ? 'connecting' : 'refused',
        detail: failure.detail,
      });
      if (waiting) pending.set(target.sessionId, { target, context });
      else {
        pending.delete(target.sessionId);
        log.warn(`Remote Control for ${target.sessionId}: ${failure.detail}`);
      }
      return failure;
    }
    pending.delete(target.sessionId);
    states.set(target.sessionId, { state: value.state });
    return { ok: true, value };
  };
  let recovery: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (signal.aborted || !pending.size || recovery) return;
    const waiting = waitingHelpers.get(deps);
    recovery = (async () => {
      const live = await probeLiveClaudeSessions({
        liveSessions: deps.liveSessionsListed ?? deps.liveSessions,
      });
      if (signal.aborted || 'reason' in live) return;
      const helper = live.value.find((entry) => entry.sessionId === waiting);
      if (helper && helper.status !== 'idle') return;
      if (waitingHelpers.get(deps) !== waiting) return;
      waitingHelpers.delete(deps);
      for (const [id, { target, context }] of Array.from(pending)) {
        if (signal.aborted) return;
        if (!pending.delete(id)) continue;
        try {
          const result = await request(target, deps, new Map(), context);
          if (signal.aborted) return;
          if (result.ok) recordFollowed(deps, id);
          else if (pending.has(id)) continue;
        } catch (error) {
          if (signal.aborted) return;
          log.warn(`Could not resume Remote Control for ${id}`, error);
          states.set(id, {
            state: 'connecting',
            detail: 'Could not check Remote Control for this session.',
          });
        }
        const state = states.get(id)?.state;
        if (state) deps.remoteControlChanged?.(id, state);
      }
    })()
      .catch((error) => {
        if (!signal.aborted) log.warn('Could not resume pending Remote Control requests', error);
      })
      .finally(() => {
        recovery = undefined;
      });
  }, 2_000);
  timer.unref();
  cleanup?.push(async () => {
    shutdown.abort();
    clearInterval(timer);
    pending.clear();
  });
  const project = <T extends WorkSummary>(value: T): T => ({
    ...value,
    remoteLink: undefined,
    remoteControl: states.get(value.ref.id)?.state,
    remoteControlDetail: states.get(value.ref.id)?.detail,
  });
  const projectResult = <T extends WorkSummary>(result: Result<T>): Result<T> =>
    result.ok ? { ok: true, value: project(result.value) } : result;
  const { status, start } = adapter;
  return withClaudeRemoteControl(
    {
      ...adapter,
      find: async (query) =>
        (await adapter.find(query)).map((group) => ({ ...group, work: group.work.map(project) })),
      status: status && (async (...args) => projectResult(await status(...args))),
      start: start && (async (...args) => projectResult(await start(...args))),
    },
    deps,
    request,
    async (...args) => {
      const result = await wake(...args);
      return result.ok
        ? {
            ok: true,
            value: { ...result.value, remoteControl: states.get(args[0].sessionId)?.state },
          }
        : result;
    }
  );
}
