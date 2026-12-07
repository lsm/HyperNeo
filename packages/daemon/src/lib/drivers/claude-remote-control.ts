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
import type { RemoteControlState } from '@hyperneo/shared/types/remote-control';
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
import type { Result, WorkAdapter, WorkCallContext, WorkDelivery, WorkSummary } from './types.ts';
import type { RemoteControlWorkValue } from './remote-control-state.ts';
import {
  awaitClaudeRemoteControlSwitch,
  probeClaudeRemoteControl,
  type ClaudeRemoteControlRead,
  type ClaudeRemoteControlSwitch,
} from './claude-remote-control-probe.ts';
import { reject } from './work-operations.ts';

const HELPER_NAME = 'Claude Desktop helper';
const LEGACY_HELPER_TITLES = ['neo-helper', 'desktop-wake'];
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

function readyHelper(record: RcToggle['record'], liveSessions: readonly ClaudeLiveSession[]) {
  if (pinnedHelper(record))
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

function remoteControlOptedOut(
  record: ClaudeDesktopRecord,
  turnedOff: ReadonlyMap<string, number>
) {
  return record.remoteControlUserEnabled === false && !turnedOff.has(record.sessionId);
}

export function requireDisconnectedTarget(
  target: RemoteControlTarget,
  records: readonly ClaudeDesktopRecord[],
  turnedOff: ReadonlyMap<string, number> = new Map()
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
  if (remoteControlOptedOut(record, turnedOff)) return alreadySet;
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

async function createHelper(deps: ClaudeDesktopAdapterDeps): Promise<Gate<RcToggle['record']>> {
  const cliSessionId = deps.newId();
  const name = desktopHelperTitle(cliSessionId);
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
      CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF,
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

export async function retireCompacted(
  records: readonly ClaudeDesktopRecord[],
  deps: ClaudeDesktopAdapterDeps
) {
  const helpers = records.filter(
    (record): record is RcToggle['record'] =>
      isCurrentHelper(record) && !record.isArchived && !!record.cliSessionId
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
  const failed = failedDesktopHelpers.get(deps);
  return (
    await retireCompacted(
      records.filter((record) => !failed?.has(record.sessionId)),
      deps
    )
  ).usable;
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
  deps: ClaudeDesktopAdapterDeps
): Promise<OpenHelper> {
  const found = findRcToggle(records, liveSessions);
  if (found?.live) return readyHelper(found.record, liveSessions);
  const pending = openingHelpers.get(deps);
  if (pending) return pending;
  const failedAt = failedOpens.get(deps);
  if (failedAt !== undefined && deps.now() - failedAt < HELPER_OPEN_RETRY_MS)
    return {
      reason: reject(
        'not_delivered',
        'Claude Code Desktop could not open its helper recently; HyperNeo tries again after ten minutes.'
      ),
    };
  const preparing = (async () => {
    const current = await loadClaudeDesktopRecords(deps, new Map());
    const live = await probeLiveClaudeSessions(deps);
    if ('reason' in live) return live;
    return openHelper(await withoutCompactedHelpers(current, deps), live.value, deps);
  })();
  openingHelpers.set(deps, preparing);
  try {
    const opened = await preparing;
    if ('reason' in opened) failedOpens.set(deps, deps.now());
    else failedOpens.delete(deps);
    return opened;
  } finally {
    openingHelpers.delete(deps);
  }
}

function hasHelperSlot(
  records: readonly ClaudeDesktopRecord[],
  usable: readonly ClaudeDesktopRecord[],
  live: readonly ClaudeLiveSession[],
  cap: number | undefined
): boolean {
  if (cap === undefined || findRcToggle(usable, live)?.live) return true;
  const held = live.filter((session) => {
    if (session.owner !== 'desktop') return false;
    const record = records.find((record) => record.cliSessionId === session.sessionId);
    return holdsDesktopSlot(record, session);
  });
  return held.length < cap;
}

export async function openCurrentDesktopHelper(
  deps: ClaudeDesktopAdapterDeps,
  failedSessionId?: string,
  context?: WorkCallContext,
  purpose: 'wake' | 'lifecycle' = 'wake'
): Promise<OpenHelper> {
  const failed = failedDesktopHelpers.get(deps) ?? new Set<string>();
  if (failedSessionId) failed.add(failedSessionId);
  failedDesktopHelpers.set(deps, failed);
  const records = await loadClaudeDesktopRecords(deps, new Map());
  const live = await probeLiveClaudeSessions(deps);
  if ('reason' in live) return live;
  const eligible = (record: ClaudeDesktopRecord) => !failed.has(record.sessionId);
  const { usable, retired } = await retireCompacted(records.filter(eligible), deps);
  if (purpose === 'wake' && !hasHelperSlot(records, usable, live.value, deps.processCap))
    return {
      reason: reject(
        'not_delivered',
        'Claude Desktop has no free slot for a helper. Close a Desktop session or turn off its Remote Control, then try again.'
      ),
    };
  const opened = await openUsableHelper(usable, live.value, deps);
  const stale = records.filter(
    (record): record is RcToggle['record'] =>
      !record.isArchived &&
      !!record.cliSessionId &&
      isDesktopHelper(record) &&
      (!isCurrentHelper(record) || !eligible(record) || pinnedHelper(record))
  );
  return archiveRetired(opened, [...retired, ...stale], deps, context);
}

const openLifecycleHelper = (deps: ClaudeDesktopAdapterDeps) =>
  openCurrentDesktopHelper(deps, undefined, undefined, 'lifecycle');

async function openHelper(
  records: readonly ClaudeDesktopRecord[],
  liveSessions: readonly ClaudeLiveSession[],
  deps: ClaudeDesktopAdapterDeps
): Promise<OpenHelper> {
  const found = findRcToggle(records, liveSessions);
  if (found?.live) return readyHelper(found.record, liveSessions);
  const candidate = createdHelpers.get(deps);
  const kept = candidate && !pinnedHelper(candidate) ? candidate : undefined;
  const made = found ? { value: found.record } : kept ? { value: kept } : await createHelper(deps);
  if ('reason' in made) return made;
  const record = made.value;
  createdHelpers.set(deps, record);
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
        `Claude Code Desktop did not open ${record.title}. Desktop may be at its process cap. The helper was retained for reuse; no replacement was created.`
      ),
    };
  }
  createdHelpers.delete(deps);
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
): Promise<Result<WorkDelivery>> {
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

const pendingWakes = new WeakMap<ClaudeDesktopAdapterDeps, Promise<void>>();

async function relayWake(
  target: RemoteControlTarget,
  deps: ClaudeDesktopAdapterDeps,
  context: WorkCallContext | undefined,
  sendLimit: 1 | 2
): Promise<OpenHelper> {
  const message = fillPrompt(CLAUDE_DESKTOP_WAKE_REQUEST, {
    request: JSON.stringify({ session_id: target.sessionId, message: CLAUDE_RC_ACTIVATE }),
  });
  let failedSessionId: string | undefined;
  for (let attempt = 0; attempt < sendLimit; attempt++) {
    const opened = await openCurrentDesktopHelper(deps, failedSessionId, context);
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
    const ready = readyHelper(helper, live.value);
    if ('reason' in ready) return ready;
    if (!cliSessionId || isDesktopLive(cliSessionId, live.value)) return ready;
    const sent = await sendClaudeMessage(helper, live.value, message, deps, context);
    if (!sent.ok && sent.reason !== 'not_delivered') return { reason: sent };
    const running = await waitUntilLive(cliSessionId, deps);
    if (running) {
      const owned = requireNoOutsideTurn(target, records, running);
      if ('reason' in owned) return owned;
      return readyHelper(helper, running);
    }
    failedSessionId = helper.sessionId;
    if (attempt + 1 === sendLimit) {
      if (sendLimit === 2) failedDesktopHelpers.get(deps)?.add(failedSessionId);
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
  sendLimit: 1 | 2 = 2
) {
  const previous = pendingWakes.get(deps) ?? Promise.resolve();
  const wake = previous.then(() => relayWake(target, deps, context, sendLimit));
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
    pinnedHelper(record) ||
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
    !isDesktopHelper(record) &&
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
  const helper = findRcToggle(records, liveSessions)?.record;
  const targetRuns = running.some(({ record }) => record?.sessionId === target.sessionId);
  const helperRuns = !!helper && running.some(({ record }) => record === helper);
  const held = running.filter(
    ({ session, record }) =>
      record?.sessionId === target.sessionId ||
      (!!helper && record === helper) ||
      holdsDesktopSlot(record, session)
  );
  const needed = Number(!helperRuns) + Number(!targetRuns);
  const short = cap === undefined ? 0 : needed - (cap - held.length);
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
      `Claude Desktop runs at most ${cap} sessions and has no free slot for ${target.title}. ${helperRuns ? 'HyperNeo may not free one: the human named or recently opened them, or they are not HyperNeo workers.' : `${HELPER_NAME} is not running to free one.`} Sessions holding slots: ${names.join(', ')}. Close one or turn its Remote Control off, then ask again.`
    ),
  };
}

export function planClaudeRemoteControl(
  target: RemoteControlTarget,
  records: readonly ClaudeDesktopRecord[],
  liveSessions: readonly ClaudeLiveSession[],
  workers: readonly SlotWorker[],
  followed: ReadonlyMap<string, number>,
  turnedOff: ReadonlyMap<string, number>,
  now: number,
  cap?: number
): { state: 'off' | 'connecting' } | { freeSlots: SlotFree[]; wake: boolean } {
  const record = records.find((candidate) => candidate.sessionId === target.sessionId);
  if (!record?.cliSessionId || record.isArchived) return { state: 'connecting' };
  if (isDesktopHelper(record) || remoteControlOptedOut(record, turnedOff)) return { state: 'off' };
  const owner = requireNoOutsideTurn(target, records, liveSessions);
  if ('reason' in owner) return { state: 'connecting' };
  const slots = planDesktopSlot(target, records, liveSessions, workers, followed, now, cap);
  if ('reason' in slots) return { state: 'connecting' };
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

export async function freeDesktopSlots(
  free: readonly SlotFree[],
  liveSessions: readonly ClaudeLiveSession[],
  deps: ClaudeDesktopAdapterDeps,
  context?: WorkCallContext
): Promise<Gate<readonly ClaudeLiveSession[]>> {
  if (!free.length) return { value: liveSessions };
  const helper = await openCurrentDesktopHelper(deps, undefined, context);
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
          `${HELPER_NAME} was asked to ${archive ? 'archive' : 'turn Remote Control off for'} ${target.title} to free a Claude Desktop slot, but Desktop has not done it yet.`
        ),
      };
  }
  return probeLiveClaudeSessions(deps);
}

type EnsuredRemoteControl =
  | { state: 'on'; delivered: boolean; url: string }
  | { state: 'off' | 'connecting' | 'refused'; delivered: boolean };

async function ensureNativeRemoteControl(
  plan: ReturnType<typeof planClaudeRemoteControl>,
  target: RemoteControlTarget,
  live: readonly ClaudeLiveSession[],
  deps: ClaudeDesktopAdapterDeps,
  context?: WorkCallContext
): Promise<EnsuredRemoteControl> {
  if ('state' in plan) return { state: plan.state, delivered: false };
  const freed = await freeDesktopSlots(plan.freeSlots, live, deps, context);
  if ('reason' in freed) return { state: 'connecting', delivered: false };
  const ready = plan.wake
    ? await runInDesktop(target, deps, context, 1)
    : await openCurrentDesktopHelper(deps, undefined, context);
  if ('reason' in ready) return { state: 'connecting', delivered: false };

  const { record, liveSessions } = ready.value;
  const read = () =>
    probeClaudeRemoteControl(record, liveSessions, target.sessionId, deps, context);
  let native = await read();
  let switched: ClaudeRemoteControlSwitch | undefined;
  let delivered = false;
  let reads = 0;
  for (;;) {
    const next = nextClaudeRemoteControlStep(native, switched, reads);
    if ('state' in next) {
      if (next.state !== 'on') return { state: next.state, delivered };
      const current = (await loadClaudeDesktopRecords(deps, new Map())).find(
        ({ sessionId }) => sessionId === target.sessionId
      );
      const url = current && !current.isArchived && claudeRemoteLink(current);
      return url ? { state: 'on', url, delivered } : { state: 'connecting', delivered };
    }
    if ('action' in next) {
      const sent = await sendRcToggleRequest(ready.value, target, deps, context);
      delivered = sent.ok && sent.value.delivered;
      switched = await awaitClaudeRemoteControlSwitch(sent, record, target.sessionId, deps);
    } else {
      await deps.sleep(next.readAfterMs);
      native = await read();
      reads++;
    }
  }
}

export const ensureRemoteControl = (superpipe({})('claude-remote-control-ensure') as PipelineAPI)
  .input(['target', 'deps', 'cache', 'context'])
  .pipe(loadClaudeDesktopRecords, ['deps', 'cache'], 'records')
  .pipe(withoutCompactedHelpers, ['records', 'deps'], 'planRecords')
  .pipe(probeLiveClaudeSessions, 'deps', 'live')
  .pipe(
    async (
      target: RemoteControlTarget,
      records: readonly ClaudeDesktopRecord[],
      live: Awaited<ReturnType<typeof probeLiveClaudeSessions>>,
      deps: ClaudeDesktopAdapterDeps,
      context: WorkCallContext | undefined
    ): Promise<EnsuredRemoteControl> => {
      const sessions = 'value' in live ? live.value : [];
      const workers = deps.processCap ? await deps.slotWorkers?.() : [];
      const plan = planClaudeRemoteControl(
        target,
        records,
        sessions,
        workers ?? [],
        followedAt.get(deps) ?? new Map(),
        offAskedAt.get(deps) ?? new Map(),
        deps.now(),
        deps.processCap
      );
      return 'reason' in live && !('state' in plan)
        ? { state: 'connecting', delivered: false }
        : ensureNativeRemoteControl(plan, target, sessions, deps, context);
    },
    ['target', 'planRecords', 'live', 'deps', 'context'],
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
  context?: WorkCallContext
): Promise<Result<{ delivered: boolean }>> {
  for (let attempt = 0; attempt < RC_ON_ATTEMPTS; attempt++) {
    const records = await loadClaudeDesktopRecords(deps, new Map());
    const live = await probeLiveClaudeSessions(deps);
    if ('reason' in live) return live.reason;
    const own = requireNoOutsideTurn(target, records, live.value);
    if ('reason' in own) return own.reason;
    const running = await runInDesktop(target, deps, context);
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
  .pipe(freeDesktopSlots, ['outcome', 'probed', 'deps', 'context'], 'result:outcome')
  .pipe(requireNoOutsideTurn, ['target', 'records', 'outcome'], 'result:outcome')
  .pipe(turnRemoteControlOn, ['target', 'deps', 'context'], 'outcome')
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
    `${HELPER_NAME} was asked to archive ${target.title}; the next release confirms it once Claude Desktop archives it.`
  );
}

export const runClaudeHelperArchive = (
  superpipe({})('claude-desktop-helper-archive') as PipelineAPI
)
  .input(['target', 'deps'])
  .pipe(admitArchiveRequest, ['target', 'deps'], 'result:outcome')
  .pipe(openLifecycleHelper, 'deps', 'result:outcome')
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
    `${HELPER_NAME} was asked to unarchive ${target.title}; Claude Desktop has not reopened it yet.`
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

export function withCheckedClaudeRemoteControl(
  adapter: WorkAdapter,
  deps: ClaudeDesktopAdapterDeps,
  wake: typeof runClaudeDesktopWake = runClaudeDesktopWake
): WorkAdapter {
  const states = new Map<string, RemoteControlState>();
  const project = <T extends WorkSummary>(value: T): T => ({
    ...value,
    remoteLink: undefined,
    remoteControl: states.get(value.ref.id),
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
    async (target, deps, cache, context) => {
      const value = await runClaudeRemoteControlEnsure(target, deps, cache, context);
      states.set(target.sessionId, value.state);
      return { ok: true, value };
    },
    async (...args) => {
      const result = await wake(...args);
      return result.ok
        ? { ok: true, value: { ...result.value, remoteControl: states.get(args[0].sessionId) } }
        : result;
    }
  );
}

const holdsRemoteControl = (record: ClaudeDesktopRecord) =>
  !record.isArchived &&
  record.remoteControlUserEnabled === true &&
  !!claudeRemoteLink(record) &&
  !isDesktopHelper(record) &&
  record.titleSource !== 'user';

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
  .pipe(openLifecycleHelper, 'deps', 'result:outcome')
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
