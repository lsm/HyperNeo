import { withWorkerProvenance } from './worker-provenance.ts';
import {
  CLAUDE_DESKTOP_HELPER_ARCHIVE_REQUEST,
  CLAUDE_DESKTOP_HELPER_BRIEF,
  CLAUDE_DESKTOP_HELPER_UNARCHIVE_REQUEST,
  CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF,
  CLAUDE_DESKTOP_WAKE_BRIEF,
  CLAUDE_DESKTOP_WAKE_REQUEST,
  CLAUDE_RC_ACTIVATE,
  CLAUDE_RC_TOGGLE_REQUEST,
  fillPrompt,
} from '@hyperneo/prompts';
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import superpipe, { type PipelineAPI } from 'superpipe';
import { Logger } from '../logger.ts';
import {
  type ClaudeDesktopAdapterDeps,
  type ClaudeDesktopRecord,
  type ClaudeLiveSession,
  type ClaudeRecordCache,
  claudeRemoteLink,
  importClaudeDesktopSession,
  loadClaudeDesktopRecords,
  locateClaudeTranscript,
  probeLiveClaudeSessions,
  runToExit,
  requireClaudeRecord,
  requireOpenClaudeRecord,
  sendClaudeMessage,
  waitUntilLive,
  withRemoteControl,
} from './claude-desktop-adapter.ts';
import type { Result, WorkAdapter, WorkCallContext, WorkDelivery } from './types.ts';
import { reject } from './work-operations.ts';

export const RC_TOGGLE_TITLE = 'neo-helper';
const DESKTOP_WAKE_TITLE = 'desktop-wake';
const DESKTOP_HELPER_PREFIX = 'desktop-helper-';
const DESKTOP_HELPER_VERSION = createHash('sha256')
  .update(CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF)
  .digest('hex')
  .slice(0, 12);
const CURRENT_HELPER = `${DESKTOP_HELPER_PREFIX}${DESKTOP_HELPER_VERSION}-`;
const log = new Logger('claude-remote-control');
const HELPER_ARCHIVE_RESEND_MS = 10 * 60_000;
const HELPER_OPEN_RETRY_MS = 10 * 60_000;
const IDLE_OFF_MS = 30 * 60_000;
const HELPER_TITLES = [RC_TOGGLE_TITLE, DESKTOP_WAKE_TITLE];
const IDLE_SWEEP_MS = 5 * 60_000;
const SLOT_RECENT_MS = 10 * 60_000;
const SLOT_POLLS = 15;
const RC_ON_ATTEMPTS = 2;
const followedAt = new WeakMap<ClaudeDesktopAdapterDeps, Map<string, number>>();
const offAskedAt = new WeakMap<ClaudeDesktopAdapterDeps, Map<string, number>>();
const nothingToTurnOff = {
  reason: { ok: true as const, value: { requested: 0 } },
};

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

function matchesHelper(record: ClaudeDesktopRecord, title: string): boolean {
  return title === CURRENT_HELPER
    ? !!record.cliSessionId && record.title === `${CURRENT_HELPER}${record.cliSessionId}`
    : record.title === title;
}

function previousDesktopHelper(record: ClaudeDesktopRecord): boolean {
  const version = record.title.match(/^desktop-helper-([a-f0-9]{12})-/)?.[1];
  return (
    HELPER_TITLES.includes(record.title) ||
    (!!version &&
      version !== DESKTOP_HELPER_VERSION &&
      !!record.cliSessionId &&
      record.title === `${DESKTOP_HELPER_PREFIX}${version}-${record.cliSessionId}`)
  );
}

function pinnedWake(record: ClaudeDesktopRecord): boolean {
  return (
    record.remoteControlUserEnabled === true &&
    (record.title === DESKTOP_WAKE_TITLE || matchesHelper(record, CURRENT_HELPER))
  );
}

function readyHelper(record: RcToggle['record'], liveSessions: readonly ClaudeLiveSession[]) {
  if (pinnedWake(record))
    return {
      reason: reject('not_delivered', `${record.title} has Remote Control on.`),
    };
  const live = liveSessions.find((candidate) => candidate.sessionId === record.cliSessionId);
  if (live?.owner !== 'desktop')
    return {
      reason: reject('unsupported', `${record.title} has no confirmed native Desktop owner.`),
    };
  return live.status === 'waiting'
    ? {
        reason: reject(
          'not_delivered',
          `${record.title} is waiting for ${live.waitingFor ?? 'a native permission prompt'}. Nothing was approved.`
        ),
      }
    : { value: { record, liveSessions } };
}

export function requireDisconnectedTarget(
  target: RemoteControlTarget,
  records: readonly ClaudeDesktopRecord[],
  turnedOff: ReadonlyMap<string, number> = new Map()
): Gate<RemoteControlTarget> {
  if (target.title === RC_TOGGLE_TITLE) return alreadySet;
  const record = records.find((candidate) => candidate.sessionId === target.sessionId);
  if (!record || !record.cliSessionId)
    return {
      reason: reject('not_found', `${target.sessionId} is not a Claude Desktop session.`),
    };
  if (record.remoteControlUserEnabled === false && !turnedOff.has(record.sessionId))
    return alreadySet;
  if (claudeRemoteLink(record)) return alreadySet;
  return { value: target };
}

export function findRcToggle(
  records: readonly ClaudeDesktopRecord[],
  liveSessions: readonly ClaudeLiveSession[],
  title = RC_TOGGLE_TITLE
): RcToggle | null {
  const live = new Set(liveSessions.map((session) => session.sessionId));
  const candidates = records
    .filter(
      (record) =>
        matchesHelper(record, title) &&
        !record.isArchived &&
        record.cliSessionId &&
        !pinnedWake(record)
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

function helperBrief(title: string) {
  if (title === CURRENT_HELPER) return CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF;
  return title === DESKTOP_WAKE_TITLE ? CLAUDE_DESKTOP_WAKE_BRIEF : CLAUDE_DESKTOP_HELPER_BRIEF;
}

async function createHelper(
  deps: ClaudeDesktopAdapterDeps,
  title: string
): Promise<Gate<RcToggle['record']>> {
  const cliSessionId = deps.newId();
  const name = title === CURRENT_HELPER ? `${title}${cliSessionId}` : title;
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
      helperBrief(title),
    ],
    deps.homeDir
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
      cwd: deps.homeDir,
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
type OpenHelper = Gate<ReadyHelper>;
const openingHelpers = new WeakMap<ClaudeDesktopAdapterDeps, Map<string, Promise<OpenHelper>>>();
const createdHelpers = new WeakMap<ClaudeDesktopAdapterDeps, Map<string, RcToggle['record']>>();
const archiveRequests = new WeakMap<ClaudeDesktopAdapterDeps, Map<string, number>>();
const failedOpens = new WeakMap<ClaudeDesktopAdapterDeps, Map<string, number>>();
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

export async function retireCompacted(
  records: readonly ClaudeDesktopRecord[],
  deps: ClaudeDesktopAdapterDeps,
  title: string,
  keep: readonly ClaudeLiveSession[] = []
) {
  const helpers = records.filter(
    (record): record is RcToggle['record'] =>
      matchesHelper(record, title) &&
      !record.isArchived &&
      !!record.cliSessionId &&
      !keep.some((session) => session.sessionId === record.cliSessionId)
  );
  const stale = await Promise.all(helpers.map((record) => compacted(record, deps)));
  const retired = helpers.filter((_, index) => stale[index]);
  return {
    usable: records.filter((record) => !retired.includes(record as RcToggle['record'])),
    retired,
  };
}

async function withoutCompactedHelpers(
  records: readonly ClaudeDesktopRecord[],
  deps: ClaudeDesktopAdapterDeps
) {
  let usable = records;
  for (const title of HELPER_TITLES) usable = (await retireCompacted(usable, deps, title)).usable;
  return usable;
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
    const at = requests.get(old.sessionId);
    if (at !== undefined && deps.now() - at < HELPER_ARCHIVE_RESEND_MS) continue;
    const sent = await sendHelperArchiveRequest(opened.value, old, deps, context);
    if (sent.ok) requests.set(old.sessionId, deps.now());
    else log.warn(`Archive of compacted ${old.title} ${old.sessionId} not sent: ${sent.detail}`);
  }
  return opened;
}

export async function openRcToggle(
  records: readonly ClaudeDesktopRecord[],
  liveSessions: readonly ClaudeLiveSession[],
  deps: ClaudeDesktopAdapterDeps,
  title = RC_TOGGLE_TITLE,
  context?: WorkCallContext,
  fresh = false
): Promise<OpenHelper> {
  const keepLive = !context;
  const keep = keepLive ? liveSessions : [];
  const { usable, retired } = await retireCompacted(records, deps, title, keep);
  const opened = await openUsableHelper(usable, liveSessions, deps, title, fresh, keepLive);
  return title === DESKTOP_WAKE_TITLE ? opened : archiveRetired(opened, retired, deps, context);
}

async function openUsableHelper(
  records: readonly ClaudeDesktopRecord[],
  liveSessions: readonly ClaudeLiveSession[],
  deps: ClaudeDesktopAdapterDeps,
  title: string,
  fresh: boolean,
  keepLive: boolean,
  eligible: (record: ClaudeDesktopRecord) => boolean = () => true
): Promise<OpenHelper> {
  if (!fresh && findRcToggle(records, liveSessions, title)?.live)
    return openHelper(records, liveSessions, deps, title);
  const opening = openingHelpers.get(deps) ?? new Map<string, Promise<OpenHelper>>();
  openingHelpers.set(deps, opening);
  const pending = opening.get(title);
  if (pending) return pending;
  const failures = failedOpens.get(deps) ?? new Map<string, number>();
  failedOpens.set(deps, failures);
  const failedAt = failures.get(title);
  if (failedAt !== undefined && deps.now() - failedAt < HELPER_OPEN_RETRY_MS)
    return {
      reason: reject(
        'not_delivered',
        `Claude Code Desktop could not open ${title} recently; HyperNeo tries again after ten minutes.`
      ),
    };
  const preparing = (async () => {
    const current = await loadClaudeDesktopRecords(deps, new Map());
    const live = await probeLiveClaudeSessions(deps);
    if ('reason' in live) return live;
    return openHelper(
      fresh
        ? []
        : (await retireCompacted(current.filter(eligible), deps, title, keepLive ? live.value : []))
            .usable,
      live.value,
      deps,
      title
    );
  })();
  opening.set(title, preparing);
  try {
    const opened = await preparing;
    if ('reason' in opened) failures.set(title, deps.now());
    else failures.delete(title);
    return opened;
  } finally {
    opening.delete(title);
  }
}

function hasHelperSlot(
  records: readonly ClaudeDesktopRecord[],
  usable: readonly ClaudeDesktopRecord[],
  live: readonly ClaudeLiveSession[],
  cap: number | undefined
): boolean {
  if (cap === undefined || findRcToggle(usable, live, CURRENT_HELPER)?.live) return true;
  const held = live.filter((session) => {
    if (session.owner !== 'desktop') return false;
    const record = records.find((record) => record.cliSessionId === session.sessionId);
    return holdsDesktopSlot(record, session) || (!!record && pinnedWake(record));
  });
  return held.length < cap;
}

export async function openCurrentDesktopHelper(
  deps: ClaudeDesktopAdapterDeps,
  failedSessionId?: string,
  context?: WorkCallContext
): Promise<OpenHelper> {
  const failed = failedDesktopHelpers.get(deps) ?? new Set<string>();
  if (failedSessionId) failed.add(failedSessionId);
  failedDesktopHelpers.set(deps, failed);
  const records = await loadClaudeDesktopRecords(deps, new Map());
  const live = await probeLiveClaudeSessions(deps);
  if ('reason' in live) return live;
  const eligible = (record: ClaudeDesktopRecord) => !failed.has(record.sessionId);
  const { usable, retired } = await retireCompacted(records.filter(eligible), deps, CURRENT_HELPER);
  if (!hasHelperSlot(records, usable, live.value, deps.processCap))
    return {
      reason: reject(
        'not_delivered',
        'Claude Desktop has no free slot for a helper. Close a Desktop session or turn off its Remote Control, then try again.'
      ),
    };
  const opened = await openUsableHelper(
    usable,
    live.value,
    deps,
    CURRENT_HELPER,
    false,
    false,
    eligible
  );
  const stale = records.filter(
    (record): record is RcToggle['record'] =>
      !record.isArchived &&
      !!record.cliSessionId &&
      (previousDesktopHelper(record) ||
        (matchesHelper(record, CURRENT_HELPER) && (!eligible(record) || pinnedWake(record))))
  );
  return archiveRetired(opened, [...retired, ...stale], deps, context);
}

async function openHelper(
  records: readonly ClaudeDesktopRecord[],
  liveSessions: readonly ClaudeLiveSession[],
  deps: ClaudeDesktopAdapterDeps,
  title = RC_TOGGLE_TITLE
): Promise<OpenHelper> {
  const found = findRcToggle(records, liveSessions, title);
  if (found?.live) return readyHelper(found.record, liveSessions);
  const created = createdHelpers.get(deps) ?? new Map<string, RcToggle['record']>();
  createdHelpers.set(deps, created);
  const candidate = created.get(title);
  const kept = candidate && !pinnedWake(candidate) ? candidate : undefined;
  const made = found
    ? { value: found.record }
    : kept
      ? { value: kept }
      : await createHelper(deps, title);
  if ('reason' in made) return made;
  const record = made.value;
  created.set(title, record);
  try {
    const imported = await importClaudeDesktopSession(
      record.cliSessionId,
      record.cwd ?? record.originCwd ?? deps.homeDir,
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
    return {
      reason: reject(
        'not_delivered',
        `Claude Code Desktop did not open ${title}. Desktop may be at its process cap. The helper was retained for reuse; no replacement was created.`
      ),
    };
  }
  created.delete(title);
  return readyHelper(record, live);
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
): Promise<Result<{ delivered: boolean }>> {
  const message = fillPrompt(CLAUDE_RC_TOGGLE_REQUEST, {
    state: 'on',
    sessionId: target.sessionId,
    title: target.title,
  });
  return sendClaudeMessage(rcToggle.record, rcToggle.liveSessions, message, deps, context);
}

export function requireNoOutsideTurn(
  target: RemoteControlTarget,
  records: readonly ClaudeDesktopRecord[],
  liveSessions: readonly ClaudeLiveSession[]
): Gate<readonly ClaudeLiveSession[]> {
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

const failedWakes = new WeakMap<ClaudeDesktopAdapterDeps, Set<string>>();
const pendingWakes = new WeakMap<ClaudeDesktopAdapterDeps, Promise<void>>();

function unusableWakes(
  records: readonly ClaudeDesktopRecord[],
  live: readonly ClaudeLiveSession[],
  failed: ReadonlySet<string>
) {
  return records.filter(
    (record) =>
      record.title === DESKTOP_WAKE_TITLE &&
      !record.isArchived &&
      (failed.has(record.sessionId) ||
        (pinnedWake(record) && live.some((session) => session.sessionId === record.cliSessionId)))
  );
}

async function retireWake(
  record: ClaudeDesktopRecord,
  helper: ReadyHelper,
  deps: ClaudeDesktopAdapterDeps,
  context?: WorkCallContext
): Promise<Gate<true>> {
  const sent = await sendHelperArchiveRequest(helper, record, deps, context);
  if (!sent.ok) return { reason: sent };
  const archived = await awaitRecord(
    record.sessionId,
    async (current) =>
      !!current.isArchived &&
      !!current.archiveSetAtMs &&
      !(await deps.liveSessions()).some((session) => session.sessionId === current.cliSessionId),
    deps
  );
  return archived
    ? { value: true }
    : {
        reason: reject('not_delivered', 'Claude Desktop did not retire the old desktop-wake.'),
      };
}

async function relayWake(
  target: RemoteControlTarget,
  helper: ReadyHelper,
  deps: ClaudeDesktopAdapterDeps,
  context?: WorkCallContext
): Promise<Gate<readonly ClaudeLiveSession[]>> {
  const failed = failedWakes.get(deps) ?? new Set<string>();
  failedWakes.set(deps, failed);
  const request = JSON.stringify({
    session_id: target.sessionId,
    message: CLAUDE_RC_ACTIVATE,
  });
  for (const fresh of [false, true]) {
    const records = await loadClaudeDesktopRecords(deps, new Map());
    const live = await probeLiveClaudeSessions(deps);
    if ('reason' in live) return live;
    const cliSessionId = records.find(
      ({ sessionId }) => sessionId === target.sessionId
    )?.cliSessionId;
    if (!cliSessionId || isDesktopLive(cliSessionId, live.value)) return live;
    const compactedWakes = (await retireCompacted(records, deps, DESKTOP_WAKE_TITLE)).retired;
    const stale = [...new Set([...unusableWakes(records, live.value, failed), ...compactedWakes])];
    for (const record of stale) {
      const retired = await retireWake(record, helper, deps, context);
      if ('reason' in retired) return retired;
      failed.delete(record.sessionId);
    }
    const current = stale.length ? await probeLiveClaudeSessions(deps) : live;
    if ('reason' in current || isDesktopLive(cliSessionId, current.value)) return current;
    const own = requireNoOutsideTurn(target, records, current.value);
    if ('reason' in own) return own;
    const wake = await openRcToggle(records, own.value, deps, DESKTOP_WAKE_TITLE, context, fresh);
    if ('reason' in wake) return wake;
    const sent = await sendClaudeMessage(
      wake.value.record,
      wake.value.liveSessions,
      fillPrompt(CLAUDE_DESKTOP_WAKE_REQUEST, { request }),
      deps,
      context
    );
    if (!sent.ok) return { reason: sent };
    const running = await waitUntilLive(cliSessionId, deps);
    if (running) return requireNoOutsideTurn(target, records, running);
    failed.add(wake.value.record.sessionId);
  }
  return {
    reason: reject(
      'not_delivered',
      `desktop-wake was asked twice to start ${target.title} in Claude Desktop, but Desktop does not run it yet.`
    ),
  };
}

function isDesktopLive(cliSessionId: string, live: readonly ClaudeLiveSession[]): boolean {
  return live.some((session) => session.sessionId === cliSessionId && session.owner === 'desktop');
}

async function runInDesktop(
  target: RemoteControlTarget,
  helper: ReadyHelper,
  records: readonly ClaudeDesktopRecord[],
  live: readonly ClaudeLiveSession[],
  deps: ClaudeDesktopAdapterDeps,
  context?: WorkCallContext
) {
  const cliSessionId = records.find(
    ({ sessionId }) => sessionId === target.sessionId
  )?.cliSessionId;
  if (!cliSessionId || isDesktopLive(cliSessionId, live)) return { value: live };
  const previous = pendingWakes.get(deps) ?? Promise.resolve();
  const wake = previous.then(() => relayWake(target, helper, deps, context));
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
type SlotFree = { archive: boolean; target: RemoteControlTarget };

const lastSeen = (record: ClaudeDesktopRecord, followed: ReadonlyMap<string, number>) =>
  Math.max(record.lastActivityAt, record.lastFocusedAt ?? 0, followed.get(record.sessionId) ?? 0);

function holdsDesktopSlot(record: ClaudeDesktopRecord | undefined, session: ClaudeLiveSession) {
  return (
    session.status !== 'idle' ||
    !record ||
    (record.remoteControlUserEnabled === true && !!claudeRemoteLink(record))
  );
}

function freeable(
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
    record.remoteControlUserEnabled === true &&
    !!claudeRemoteLink(record) &&
    !HELPER_TITLES.includes(record.title) &&
    now - lastSeen(record, followed) >= SLOT_RECENT_MS
  );
}

export function planDesktopSlot(
  target: RemoteControlTarget,
  records: readonly ClaudeDesktopRecord[],
  liveSessions: readonly ClaudeLiveSession[],
  workers: readonly SlotWorker[],
  followed: ReadonlyMap<string, number>,
  now: number,
  cap: number | undefined
): Gate<SlotFree[]> {
  const running = liveSessions
    .filter((session) => session.owner === 'desktop')
    .map((session) => ({
      session,
      record: records.find((record) => record.cliSessionId === session.sessionId),
    }));
  const held = running.filter(({ session, record }) => holdsDesktopSlot(record, session));
  const runs = (record?: ClaudeDesktopRecord) =>
    running.some((process) => process.record && process.record === record);
  const helper = findRcToggle(records, liveSessions)?.record;
  const wake = findRcToggle(records, liveSessions, DESKTOP_WAKE_TITLE)?.record;
  const targetRuns = runs(records.find((record) => record.sessionId === target.sessionId));
  const helperRuns = runs(helper);
  const retired =
    !targetRuns && helperRuns
      ? held.filter(({ record }) => record && !record.isArchived && pinnedWake(record)).length
      : 0;
  const needed = Number(!helperRuns) + (targetRuns ? 0 : 1 + Number(!runs(wake)));
  const short = cap === undefined ? 0 : needed - (cap - held.length + retired);
  if (short <= 0) return { value: [] };
  const free = held
    .flatMap(({ session, record }) => {
      const worker = workers.find((candidate) => candidate.id === record?.sessionId);
      return worker && !worker.named && freeable(record, session, followed, now)
        ? [{ record, released: worker.released }]
        : [];
    })
    .sort(
      (a, b) =>
        Number(b.released) - Number(a.released) ||
        lastSeen(a.record, followed) - lastSeen(b.record, followed)
    )
    .slice(0, short);
  if (helperRuns && free.length === short)
    return {
      value: free.map(({ record, released }) => ({
        archive: released,
        target: { sessionId: record.sessionId, title: record.title },
      })),
    };
  const names = held.map(
    ({ session, record }) => record?.title ?? session.name ?? session.sessionId
  );
  return {
    reason: reject(
      'not_delivered',
      `Claude Desktop runs at most ${cap} sessions and has no free slot for ${target.title}. ${helperRuns ? 'HyperNeo may not free one: the human named or recently opened them, or they are not HyperNeo workers.' : `${RC_TOGGLE_TITLE} is not running to free one.`} Sessions holding slots: ${names.join(', ')}. Close one or turn its Remote Control off, then ask again.`
    ),
  };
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

export async function freeDesktopSlots(
  free: readonly SlotFree[],
  records: readonly ClaudeDesktopRecord[],
  liveSessions: readonly ClaudeLiveSession[],
  deps: ClaudeDesktopAdapterDeps,
  context?: WorkCallContext
): Promise<Gate<readonly ClaudeLiveSession[]>> {
  if (!free.length) return { value: liveSessions };
  const helper = await openRcToggle(records, liveSessions, deps, RC_TOGGLE_TITLE, context);
  if ('reason' in helper) return helper;
  const asked = offAskedAt.get(deps) ?? new Map<string, number>();
  offAskedAt.set(deps, asked);
  for (const { archive, target } of free) {
    const fresh = (await loadClaudeDesktopRecords(deps, new Map())).find(
      (record) => record.sessionId === target.sessionId
    );
    const live = await deps.liveSessions().catch((): readonly ClaudeLiveSession[] => []);
    const session = live.find((candidate) => candidate.sessionId === fresh?.cliSessionId);
    if (!freeable(fresh, session, followedAt.get(deps) ?? new Map(), deps.now())) continue;
    if (!archive) asked.set(target.sessionId, deps.now());
    const message = archive
      ? fillPrompt(CLAUDE_DESKTOP_HELPER_ARCHIVE_REQUEST, { ...target })
      : fillPrompt(CLAUDE_RC_TOGGLE_REQUEST, { state: 'off', ...target });
    const sent = await sendClaudeMessage(
      helper.value.record,
      helper.value.liveSessions,
      message,
      deps,
      context
    );
    if (!sent.ok) return { reason: sent };
    const freed = await awaitRecord(
      target.sessionId,
      (record) => (archive ? !!record.isArchived : record.remoteControlUserEnabled === false),
      deps
    );
    if (!freed)
      return {
        reason: reject(
          'not_delivered',
          `${RC_TOGGLE_TITLE} was asked to ${archive ? 'archive' : 'turn Remote Control off for'} ${target.title} to free a Claude Desktop slot, but Desktop has not done it yet.`
        ),
      };
  }
  return probeLiveClaudeSessions(deps);
}

export async function turnRemoteControlOn(
  helper: {
    record: RcToggle['record'];
    liveSessions: readonly ClaudeLiveSession[];
  },
  target: RemoteControlTarget,
  deps: ClaudeDesktopAdapterDeps,
  context?: WorkCallContext
): Promise<Result<{ delivered: boolean }>> {
  for (let attempt = 0; attempt < RC_ON_ATTEMPTS; attempt++) {
    const records = await loadClaudeDesktopRecords(deps, new Map());
    const live = await probeLiveClaudeSessions(deps);
    if ('reason' in live) return live.reason;
    const own = requireNoOutsideTurn(target, records, live.value);
    if ('reason' in own) return own.reason;
    const current = attempt
      ? await openRcToggle(records, own.value, deps, RC_TOGGLE_TITLE, context)
      : { value: helper };
    if ('reason' in current) return current.reason;
    const running = await runInDesktop(target, current.value, records, own.value, deps, context);
    if ('reason' in running) return running.reason;
    const sent = await sendRcToggleRequest(current.value, target, deps, context);
    if (!sent.ok) return sent;
    const on = await awaitRecord(target.sessionId, (record) => !!claudeRemoteLink(record), deps);
    if (on) return { ok: true, value: { delivered: true } };
  }
  return reject(
    'not_delivered',
    `${RC_TOGGLE_TITLE} was asked ${RC_ON_ATTEMPTS} times to turn Remote Control on for ${target.title}, but Claude Desktop still shows it off.`
  );
}

export const runClaudeRemoteControlRequest = (
  superpipe({})('claude-remote-control-request') as PipelineAPI
)
  .input(['target', 'deps', 'cache', 'context'])
  .pipe(loadClaudeDesktopRecords, ['deps', 'cache'], 'records')
  .pipe(
    (deps: ClaudeDesktopAdapterDeps) => offAskedAt.get(deps) ?? new Map<string, number>(),
    'deps',
    'turnedOff'
  )
  .pipe(requireDisconnectedTarget, ['target', 'records', 'turnedOff'], 'result:outcome')
  .pipe(probeLiveClaudeSessions, 'deps', 'result:outcome')
  .pipe(requireNoOutsideTurn, ['target', 'records', 'outcome'], 'result:outcome')
  .pipe((live: readonly ClaudeLiveSession[]) => live, 'outcome', 'probed')
  .pipe(
    async (deps: ClaudeDesktopAdapterDeps) => (deps.processCap ? await deps.slotWorkers?.() : []),
    'deps',
    'workers'
  )
  .pipe(withoutCompactedHelpers, ['records', 'deps'], 'planRecords')
  .pipe(
    (
      target: RemoteControlTarget,
      records: readonly ClaudeDesktopRecord[],
      probed: readonly ClaudeLiveSession[],
      workers: readonly SlotWorker[] | undefined,
      deps: ClaudeDesktopAdapterDeps
    ) =>
      planDesktopSlot(
        target,
        records,
        probed,
        workers ?? [],
        followedAt.get(deps) ?? new Map(),
        deps.now(),
        deps.processCap
      ),
    ['target', 'planRecords', 'probed', 'workers', 'deps'],
    'result:outcome'
  )
  .pipe(freeDesktopSlots, ['outcome', 'records', 'probed', 'deps', 'context'], 'result:outcome')
  .pipe(requireNoOutsideTurn, ['target', 'records', 'outcome'], 'result:outcome')
  .pipe((live: readonly ClaudeLiveSession[]) => live, 'outcome', 'liveSessions')
  .pipe(
    (
      records: readonly ClaudeDesktopRecord[],
      liveSessions: readonly ClaudeLiveSession[],
      deps: ClaudeDesktopAdapterDeps,
      context?: WorkCallContext
    ) => openRcToggle(records, liveSessions, deps, RC_TOGGLE_TITLE, context),
    ['records', 'liveSessions', 'deps', 'context'],
    'result:outcome'
  )
  .pipe(turnRemoteControlOn, ['outcome', 'target', 'deps', 'context'], 'outcome')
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
  if (target.title === RC_TOGGLE_TITLE)
    return {
      reason: reject('unsupported', `${RC_TOGGLE_TITLE} never archives itself.`),
    };
  const at = archiveRequests.get(deps)?.get(target.sessionId);
  return at !== undefined && deps.now() - at < HELPER_ARCHIVE_RESEND_MS
    ? {
        reason: reject(
          'not_delivered',
          `${RC_TOGGLE_TITLE} was asked to archive ${target.title}; waiting for Claude Desktop to archive it.`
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
  const records = await loadClaudeDesktopRecords(deps, new Map());
  if (
    records.some(
      (record) =>
        record.sessionId === target.sessionId && record.isArchived && record.archiveSetAtMs
    )
  )
    return { ok: true, value: { archived: true } };
  return reject(
    'not_delivered',
    `${RC_TOGGLE_TITLE} was asked to archive ${target.title}; the next release confirms it once Claude Desktop archives it.`
  );
}

export const runClaudeHelperArchive = (
  superpipe({})('claude-desktop-helper-archive') as PipelineAPI
)
  .input(['target', 'deps'])
  .pipe(admitArchiveRequest, ['target', 'deps'], 'result:outcome')
  .pipe(
    (deps: ClaudeDesktopAdapterDeps) => loadClaudeDesktopRecords(deps, new Map()),
    'deps',
    'records'
  )
  .pipe(probeLiveClaudeSessions, 'deps', 'result:outcome')
  .pipe((live: readonly ClaudeLiveSession[]) => live, 'outcome', 'liveSessions')
  .pipe(openRcToggle, ['records', 'liveSessions', 'deps'], 'result:outcome')
  .pipe(sendHelperArchiveRequest, ['outcome', 'target', 'deps'], 'outcome')
  .pipe(awaitAppArchive, ['outcome', 'target', 'deps'], 'outcome')
  .endAsync('outcome') as (
  target: RemoteControlTarget,
  deps: ClaudeDesktopAdapterDeps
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
  const records = await loadClaudeDesktopRecords(deps, new Map());
  if (records.some((record) => record.sessionId === target.sessionId && !record.isArchived))
    return { ok: true, value: { unarchived: true } };
  return reject(
    'not_delivered',
    `${RC_TOGGLE_TITLE} was asked to unarchive ${target.title}; Claude Desktop has not reopened it yet.`
  );
}

export const runClaudeHelperUnarchive = (
  superpipe({})('claude-desktop-helper-unarchive') as PipelineAPI
)
  .input(['target', 'deps'])
  .pipe(
    (deps: ClaudeDesktopAdapterDeps) => loadClaudeDesktopRecords(deps, new Map()),
    'deps',
    'records'
  )
  .pipe(probeLiveClaudeSessions, 'deps', 'result:outcome')
  .pipe((live: readonly ClaudeLiveSession[]) => live, 'outcome', 'liveSessions')
  .pipe(openRcToggle, ['records', 'liveSessions', 'deps'], 'result:outcome')
  .pipe(sendHelperUnarchiveRequest, ['outcome', 'target', 'deps'], 'outcome')
  .pipe(awaitAppUnarchive, ['outcome', 'target', 'deps'], 'outcome')
  .endAsync('outcome') as (
  target: RemoteControlTarget,
  deps: ClaudeDesktopAdapterDeps
) => Promise<Result<{ unarchived: true }>>;

export function withClaudeRemoteControl(
  adapter: WorkAdapter,
  deps: ClaudeDesktopAdapterDeps,
  request: typeof runClaudeRemoteControlRequest = runClaudeRemoteControlRequest,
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
        const delivery = await wake(target, message, deps, context);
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
      if (asked.ok) {
        const followed = followedAt.get(deps) ?? new Map<string, number>();
        followedAt.set(deps, followed.set(ref.id, deps.now()));
      }
      return asked;
    },
    send: (ref, message, context) =>
      wake({ sessionId: ref.id, title: ref.id }, message, deps, context),
    steer: (ref, message, context) =>
      wake({ sessionId: ref.id, title: ref.id }, message, deps, context),
  };
}

const holdsRemoteControl = (record: ClaudeDesktopRecord) =>
  !record.isArchived &&
  record.remoteControlUserEnabled === true &&
  !!claudeRemoteLink(record) &&
  !HELPER_TITLES.includes(record.title);

function requireRemoteControlRecords(
  records: readonly ClaudeDesktopRecord[]
): typeof nothingToTurnOff | { value: readonly ClaudeDesktopRecord[] } {
  return records.some(holdsRemoteControl) ? { value: records } : nothingToTurnOff;
}

export function pickIdleRemoteControl(
  records: readonly ClaudeDesktopRecord[],
  liveSessions: readonly ClaudeLiveSession[],
  followed: ReadonlyMap<string, number>,
  now: number,
  asked: ReadonlyMap<string, number> = new Map()
): RemoteControlTarget[] {
  return records
    .filter((record) => {
      if (!holdsRemoteControl(record)) return false;
      if (now - (asked.get(record.sessionId) ?? -Infinity) < IDLE_OFF_MS) return false;
      const live = liveSessions.find((session) => session.sessionId === record.cliSessionId);
      if (live?.owner !== 'desktop' || live.status !== 'idle') return false;
      const seen = Math.max(
        record.lastActivityAt,
        record.lastFocusedAt ?? 0,
        followed.get(record.sessionId) ?? 0
      );
      return now - seen >= IDLE_OFF_MS;
    })
    .map((record) => ({ sessionId: record.sessionId, title: record.title }));
}

async function sendRemoteControlOff(
  helper: {
    record: RcToggle['record'];
    liveSessions: readonly ClaudeLiveSession[];
  },
  targets: readonly RemoteControlTarget[],
  deps: ClaudeDesktopAdapterDeps
): Promise<Result<{ requested: number }>> {
  let requested = 0;
  const asked = offAskedAt.get(deps) ?? new Map<string, number>();
  offAskedAt.set(deps, asked);
  const records = await loadClaudeDesktopRecords(deps, new Map());
  const live = await deps.liveSessions().catch((): readonly ClaudeLiveSession[] => []);
  for (const target of targets) {
    const still = pickIdleRemoteControl(
      records.filter((record) => record.sessionId === target.sessionId),
      live,
      followedAt.get(deps) ?? new Map(),
      deps.now(),
      asked
    );
    if (!still.length || (await deps.linkedSession?.(target.sessionId, deps.now()))) continue;
    const message = fillPrompt(CLAUDE_RC_TOGGLE_REQUEST, {
      state: 'off',
      sessionId: target.sessionId,
      title: target.title,
    });
    const sent = await sendClaudeMessage(helper.record, helper.liveSessions, message, deps);
    asked.set(target.sessionId, deps.now());
    if (sent.ok) requested++;
    else log.warn(`Remote Control off for ${target.sessionId} not sent: ${sent.detail}`);
  }
  return { ok: true, value: { requested } };
}

export const runClaudeRemoteControlIdleOff = (
  superpipe({})('claude-remote-control-idle-off') as PipelineAPI
)
  .input(['deps'])
  .pipe(
    (deps: ClaudeDesktopAdapterDeps) => loadClaudeDesktopRecords(deps, new Map()),
    'deps',
    'records'
  )
  .pipe(requireRemoteControlRecords, 'records', 'result:outcome')
  .pipe(probeLiveClaudeSessions, 'deps', 'result:outcome')
  .pipe((live: readonly ClaudeLiveSession[]) => live, 'outcome', 'liveSessions')
  .pipe(
    async (
      records: readonly ClaudeDesktopRecord[],
      liveSessions: readonly ClaudeLiveSession[],
      deps: ClaudeDesktopAdapterDeps
    ) => {
      const idle = pickIdleRemoteControl(
        records,
        liveSessions,
        followedAt.get(deps) ?? new Map(),
        deps.now(),
        offAskedAt.get(deps)
      );
      const eligible = await Promise.all(
        idle.map(
          async ({ sessionId }) =>
            (await deps.trustedWorker?.(sessionId)) &&
            !(await deps.linkedSession?.(sessionId, deps.now()))
        )
      );
      const targets = idle.filter((_, index) => eligible[index]);
      return targets.length ? { value: targets } : nothingToTurnOff;
    },
    ['records', 'liveSessions', 'deps'],
    'result:outcome'
  )
  .pipe((targets: readonly RemoteControlTarget[]) => targets, 'outcome', 'targets')
  .pipe(openRcToggle, ['records', 'liveSessions', 'deps'], 'result:outcome')
  .pipe(sendRemoteControlOff, ['outcome', 'targets', 'deps'], 'outcome')
  .endAsync('outcome') as (
  deps: ClaudeDesktopAdapterDeps
) => Promise<Result<{ requested: number }>>;

export function startClaudeRemoteControlIdleSweep(
  deps: ClaudeDesktopAdapterDeps
): () => Promise<void> {
  if (process.env.NODE_ENV === 'test') return async () => {};
  let running = false;
  const sweep = () => {
    if (running) return;
    running = true;
    void runClaudeRemoteControlIdleOff(deps)
      .then((outcome) => {
        if (!outcome.ok) log.warn(`Idle Remote Control sweep skipped: ${outcome.detail}`);
      })
      .catch((error: unknown) => log.warn(`Idle Remote Control sweep failed: ${String(error)}`))
      .finally(() => {
        running = false;
      });
  };
  const timer = setInterval(sweep, IDLE_SWEEP_MS);
  timer.unref?.();
  return async () => clearInterval(timer);
}
