import { MODEL_HOLD_NOTICE_PREFIX, planModelHoldNotices } from './model-hold-notices.ts';
import type { NeoWorkingSession } from '@hyperneo/shared/types/neo-snapshot';
import type { SDKMessage } from '@hyperneo/shared/sdk';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../../storage/database.ts';
import { isBusyWork } from '../drivers/work-operations.ts';
import type { PlaceGroup, WorkRef, WorkStatus } from '../drivers/types.ts';
import type { NeoSessionSeenRepository } from '../../storage/repositories/neo-session-seen-repository.ts';
import type { Logger } from '../logger.ts';
import { invokeOperation } from '../operations/invoke.ts';
import type { OperationRegistry } from '../operations/registry.ts';
import { readDriverLastInputAt, readDriverLive } from './driver-work.ts';
import { planNeoSessionReads } from './session-ask-links.ts';
import {
  keepNeoSessionNoticeGroups,
  keepNeoSessionNotices,
  listNeoWatchedSessions,
  neoSessionNoticeGroup,
  planNeoSessionNotice,
  planNeoSessionNoticeGroup,
  planNeoSessionRevisit,
  planNeoSessionWatch,
  savedNeoSessionNoticeGroups,
  NEO_SESSION_GROUPS_MAX,
  NEO_SESSION_WATCH_LIMIT,
  type NeoListedSession,
  type NeoSessionNotice,
  type NeoSessionNoticeGroup,
  type NeoSessionSeen,
} from './session-watch.ts';

type NeoSessionDetail = Parameters<typeof planNeoSessionNotice>[2];
type PlannedNotice = ReturnType<typeof planNeoSessionNotice>;

export type NeoSessionWatcherDeps = {
  db: Pick<Database, 'getSDKMessageRepo' | 'writeSDKMessage'>;
  defaultSessionId: () => string | undefined;
  working: () => Promise<readonly NeoWorkingSession[]>;
  announceSessionNoticeGroup: (group: NeoSessionNoticeGroup) => void;
  announceSessionNotice: (notice: NeoSessionNotice) => void;
  tellSessionQuestion: (root: string, notice: NeoSessionNotice) => Promise<void>;
  log: Logger;
  seen: Pick<NeoSessionSeenRepository, 'list' | 'update'>;
  registry: () => OperationRegistry;
  followedCardRefs: (now: number) => WorkRef[] | Promise<WorkRef[]>;
  mutedSessions: () => readonly string[] | undefined;
  recordTurns: (ref: WorkRef) => Promise<void>;
  notifyChanged: () => void;
};

export class NeoSessionWatcher {
  sessionNotices: NeoSessionNotice[] = [];
  modelHoldNotices: NeoSessionNotice[] = [];
  private modelHoldsSeen: Map<string, NeoSessionSeen>;
  sessionNoticeGroups: NeoSessionNoticeGroup[] = [];
  openSessionNotices: NeoSessionNotice[] = [];
  private readonly sessionsSeen: Map<string, NeoSessionSeen>;
  private readonly savedSeen: Map<string, NeoSessionSeen>;
  private sessionsCheckedAt = new Map<string, number>();

  constructor(private readonly deps: NeoSessionWatcherDeps) {
    const seen = deps.seen.list();
    this.sessionsSeen = new Map(seen.filter(([key]) => !key.startsWith(MODEL_HOLD_NOTICE_PREFIX)));
    this.modelHoldsSeen = new Map(seen.filter(([key]) => key.startsWith(MODEL_HOLD_NOTICE_PREFIX)));
    this.savedSeen = new Map(seen);
  }

  readonly watchSessions = (superpipe({})('neo-session-watch') as PipelineAPI)
    .input(['now'])
    .pipe(
      () => {
        const root = this.deps.defaultSessionId();
        return root ? { value: root } : { reason: 'no_root' as const };
      },
      'now',
      'result:root'
    )
    .pipe(
      async (root: string, now: number) => {
        const plan = planModelHoldNotices(
          root,
          await this.deps.working(),
          this.modelHoldsSeen,
          now
        );
        const changed = JSON.stringify(plan.active) !== JSON.stringify(this.modelHoldNotices);
        this.modelHoldsSeen = plan.seen;
        this.modelHoldNotices = plan.active;
        await this.saveSeen();
        for (const notice of plan.added) this.deps.announceSessionNotice(notice);
        if (changed) this.deps.notifyChanged();
      },
      ['root', 'now']
    )
    .pipe(
      async (root: string, now: number) => {
        const outcome = await invokeOperation(
          this.deps.registry(),
          'work.find',
          { localOnly: true, limit: NEO_SESSION_WATCH_LIMIT },
          { source: 'internal', sessionId: root, role: 'neo' }
        );
        const value =
          outcome.kind === 'completed'
            ? (outcome.value as {
                places?: PlaceGroup[];
                unreachable?: unknown[];
                more?: boolean;
              } | null)
            : null;
        return {
          sessions: listNeoWatchedSessions(
            value?.places ?? [],
            await this.deps.followedCardRefs(now),
            now,
            this.deps.mutedSessions()
          ),
          complete: !!value?.places && !value.unreachable?.length && !value.more,
        };
      },
      ['root', 'now'],
      'listed'
    )
    .pipe(
      (listed: { sessions: NeoListedSession[]; complete: boolean }) =>
        planNeoSessionWatch(listed.sessions, this.sessionsSeen),
      'listed',
      'plan'
    )
    .pipe(
      (
        listed: { sessions: NeoListedSession[]; complete: boolean },
        plan: ReturnType<typeof planNeoSessionWatch>,
        now: number
      ) => ({
        sessions: planNeoSessionReads(listed.sessions, plan.reads, this.sessionsCheckedAt, now),
      }),
      ['listed', 'plan', 'now'],
      'revisits'
    )
    .pipe(
      async (
        root: string,
        plan: ReturnType<typeof planNeoSessionWatch>,
        revisits: { sessions: NeoListedSession[] }
      ) => {
        const sessions = [...plan.reads, ...revisits.sessions];
        const reads = await Promise.all(
          sessions.map(async (session) => {
            const outcome = await invokeOperation(
              this.deps.registry(),
              'work.status',
              { ref: session.ref },
              { source: 'internal', sessionId: root, role: 'neo' }
            );
            const live = readDriverLive(outcome);
            if (live && !isBusyWork(live.status))
              await this.deps
                .recordTurns(session.ref)
                .catch((error) => this.deps.log.warn('Worker turns pending', error));
            return live
              ? {
                  status: live.status,
                  lastInputAt: readDriverLastInputAt(outcome),
                  question: live.turnQuestion,
                }
              : null;
          })
        );
        return {
          details: reads.slice(0, plan.reads.length),
          revisited: reads.slice(plan.reads.length),
          statuses: new Map(
            revisits.sessions.flatMap((session, index) => {
              const detail = reads[plan.reads.length + index];
              return detail ? [[session.key, detail.status] as const] : [];
            })
          ),
          checked: sessions.filter((_, index) => reads[index]).map((session) => session.key),
        };
      },
      ['root', 'plan', 'revisits'],
      'read'
    )
    .pipe(
      (
        plan: ReturnType<typeof planNeoSessionWatch>,
        revisits: { sessions: NeoListedSession[] },
        read: { details: NeoSessionDetail[]; revisited: NeoSessionDetail[] },
        now: number
      ) => ({
        planned: plan.reads.map((session, index) =>
          planNeoSessionNotice(
            session,
            this.sessionsSeen.get(session.key)!,
            read.details[index],
            now
          )
        ),
        revisited: revisits.sessions.flatMap((session, index) => {
          const seen = this.sessionsSeen.get(session.key);
          const planned = seen && planNeoSessionRevisit(session, seen, read.revisited[index], now);
          return planned ? [{ key: session.key, ...planned }] : [];
        }),
      }),
      ['plan', 'revisits', 'read', 'now'],
      'notices'
    )
    .pipe(
      (notices: { planned: PlannedNotice[]; revisited: PlannedNotice[] }) => ({
        notices: [...notices.planned, ...notices.revisited].flatMap((item) =>
          item.notice ? [item.notice] : []
        ),
      }),
      'notices',
      'added'
    )
    .pipe(
      (added: { notices: NeoSessionNotice[] }, now: number) =>
        planNeoSessionNoticeGroup(this.openSessionNotices, added.notices, now),
      ['added', 'now'],
      'grouped'
    )
    .pipe(
      async (root: string, added: { notices: NeoSessionNotice[] }) => {
        for (const notice of added.notices)
          if (notice.question) await this.deps.tellSessionQuestion(root, notice);
      },
      ['root', 'added']
    )
    .pipe(
      async (
        listed: { sessions: NeoListedSession[]; complete: boolean },
        plan: ReturnType<typeof planNeoSessionWatch>,
        notices: { planned: PlannedNotice[]; revisited: (PlannedNotice & { key: string })[] },
        read: { statuses: ReadonlyMap<string, WorkStatus>; checked: readonly string[] },
        now: number
      ) => {
        const keep = new Set(listed.sessions.map((session) => session.key));
        if (listed.complete)
          for (const key of [...this.sessionsSeen.keys()])
            if (!keep.has(key)) this.sessionsSeen.delete(key);
        for (const [key, seen] of plan.baseline) this.sessionsSeen.set(key, seen);
        plan.reads.forEach((session, index) =>
          this.sessionsSeen.set(session.key, notices.planned[index].seen)
        );
        for (const [key, status] of read.statuses) {
          const seen = this.sessionsSeen.get(key);
          if (seen) this.sessionsSeen.set(key, { ...seen, status });
        }
        for (const { key, seen } of notices.revisited) this.sessionsSeen.set(key, seen);
        const held = notices.revisited.filter((item) => !item.notice).map((item) => item.key);
        for (const key of read.checked)
          if (!held.includes(key)) this.sessionsCheckedAt.set(key, now);
        for (const key of [...this.sessionsCheckedAt.keys()])
          if (!this.sessionsSeen.has(key)) this.sessionsCheckedAt.delete(key);
        await this.saveSeen();
      },
      ['listed', 'plan', 'notices', 'read', 'now']
    )
    .pipe(
      async (
        root: string,
        listed: { sessions: NeoListedSession[]; complete: boolean },
        added: { notices: NeoSessionNotice[] },
        grouped: ReturnType<typeof planNeoSessionNoticeGroup>
      ) => {
        this.openSessionNotices = grouped.open;
        this.sessionNotices = keepNeoSessionNotices(this.sessionNotices, added.notices);
        for (const notice of added.notices) this.deps.announceSessionNotice(notice);
        for (const group of grouped.closed) await this.postSessionNoticeGroup(root, group);
        if (added.notices.length || grouped.closed.length) this.deps.notifyChanged();
      },
      ['root', 'listed', 'added', 'grouped']
    )
    .endAsync('root') as (now: number) => Promise<unknown>;

  private async saveSeen(): Promise<void> {
    const removed: string[] = [];
    const changed: [string, NeoSessionSeen][] = [];
    for (const key of this.savedSeen.keys())
      if (!this.sessionsSeen.has(key) && !this.modelHoldsSeen.has(key)) removed.push(key);
    for (const group of [this.sessionsSeen, this.modelHoldsSeen]) {
      for (const [key, seen] of group) {
        const prior = this.savedSeen.get(key);
        if (
          !prior ||
          prior.listed !== seen.listed ||
          prior.status !== seen.status ||
          prior.question !== seen.question ||
          prior.wait !== seen.wait
        )
          changed.push([key, seen]);
      }
    }
    if (!removed.length && !changed.length) return;
    try {
      await this.deps.seen.update({ removed, changed });
      for (const key of removed) this.savedSeen.delete(key);
      for (const [key, seen] of changed) this.savedSeen.set(key, seen);
    } catch (error) {
      this.deps.log.warn('Neo session watch state could not be saved', error);
    }
  }

  async flushSessionNoticeGroup(): Promise<void> {
    const group = neoSessionNoticeGroup(this.openSessionNotices);
    this.openSessionNotices = [];
    const root = group && this.deps.defaultSessionId();
    if (!group || !root) return;
    try {
      await this.postSessionNoticeGroup(root, group);
    } catch (error) {
      this.deps.log.warn('Neo session notice group could not be saved at shutdown', error);
    }
  }

  loadSessionNoticeGroups(): void {
    const root = this.deps.defaultSessionId();
    if (!root) return;
    try {
      this.sessionNoticeGroups = savedNeoSessionNoticeGroups(
        this.deps.db
          .getSDKMessageRepo()
          .getLatestSDKMessagesByType(root, 'system', 'session_notices', NEO_SESSION_GROUPS_MAX)
      );
    } catch (error) {
      this.deps.log.warn('Neo session notice groups could not be reloaded', error);
    }
  }

  async postSessionNoticeGroup(root: string, group: NeoSessionNoticeGroup): Promise<void> {
    if (this.sessionNoticeGroups.some((kept) => kept.id === group.id)) return;
    const saved = await this.deps.db.writeSDKMessage('saveSDKMessage', root, {
      type: 'system',
      subtype: 'session_notices',
      uuid: group.id,
      session_id: root,
      content: group.line,
      group,
    } as unknown as SDKMessage);
    if (!saved) {
      this.deps.log.warn(`Neo session notice group ${group.id} could not be saved`);
      return;
    }
    this.sessionNoticeGroups = keepNeoSessionNoticeGroups(this.sessionNoticeGroups, group);
    this.deps.announceSessionNoticeGroup(group);
  }
}
