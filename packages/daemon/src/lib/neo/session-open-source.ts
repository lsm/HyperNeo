import type { Session } from '@hyperneo/shared';
import type { NeoQuestionSource } from '@hyperneo/shared/types/neo-ask';
import { isClaudeRemoteControlUrl } from '@hyperneo/shared/types/remote-control';
import { workerIdentity, workerEngine } from '@hyperneo/shared/types/worker-identity';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { type FindWorkInputSchema, FindWorkResultSchema } from '../drivers/find-operation.ts';
import {
  isRetryableRemoteControlFailure,
  RemoteControlWorkValueSchema,
} from '../drivers/remote-control-state.ts';
import { WorkSummarySchema, WorkUnarchivedSchema, type WorkRef } from '../drivers/types.ts';
import type { OperationOutcome } from '../operations/invoke.ts';
import { neoSafeSessionLink } from '../../storage/repositories/neo-todo-session-repository.ts';
import { sessionWorkerRef } from './worker-identity.ts';

type Outcome =
  | { status: 'found'; source: NeoQuestionSource }
  | { status: 'not_found' | 'unavailable'; source: null; detail?: string; retryRef?: WorkRef };
type Plan = {
  ref: WorkRef;
  local: Session | null;
  bare: boolean;
  match?: z.infer<typeof WorkSummarySchema>;
};
type Read = (
  name: 'work.find' | 'work.status' | 'work.remoteControl' | 'neo.session.unarchive',
  input: { ref: WorkRef } | z.input<typeof FindWorkInputSchema>
) => Promise<OperationOutcome>;
type Sleep = (ms: number) => Promise<void>;
const failed = (status: 'not_found' | 'unavailable') => ({ reason: { status, source: null } });
const withheld = (detail: string, retryRef?: WorkRef) => ({
  reason: { status: 'unavailable' as const, source: null, detail, ...(retryRef && { retryRef }) },
});
const Refused = z.object({ ok: z.literal(false), reason: z.string(), detail: z.string() });
const Restored = z.object({ ok: z.literal(true), value: WorkUnarchivedSchema });
const RemoteOff = z.object({
  ok: z.literal(true),
  value: z.object({ remoteControl: z.literal(false) }),
});
const Unchanged = z.object({
  ok: z.literal(true),
  value: z.object({ delivered: z.literal(false) }),
});
const RemoteOn = z.object({
  ok: z.literal(true),
  value: z.object({ remoteControl: z.literal(true) }),
});
const FOLLOW_POLLS = 30;
const FOLLOW_POLL_MS = 2_000;
const FOLLOW_ANSWER_MS = 45_000;
const completed = (outcome: OperationOutcome) =>
  outcome.kind === 'completed' ? outcome.value : null;
const Current = z.object({ ok: z.literal(true), value: WorkSummarySchema });
const Busy = z.object({ ok: z.literal(false), reason: z.literal('busy') });
const Checked = z.object({ ok: z.literal(true), value: RemoteControlWorkValueSchema });

async function findWork(ref: WorkRef, read: Read) {
  const found = FindWorkResultSchema.safeParse(
    completed(
      await read('work.find', {
        idPrefix: ref.id,
        adapters: [ref.adapter],
        includeClosed: true,
        localOnly: !ref.daemon,
        limit: 50,
      })
    )
  );
  return found.data?.places
    .flatMap((place) => place.work)
    .find(
      (work) =>
        work.ref.adapter === ref.adapter && work.ref.daemon === ref.daemon && work.ref.id === ref.id
    );
}

async function turnRemoteControlOn(
  plan: Plan,
  follow: boolean | undefined,
  read: Read,
  sleep: Sleep | undefined,
  checkedDesktop: boolean | undefined
) {
  if (follow !== true || plan.local || (checkedDesktop && plan.ref.adapter === 'claude-desktop'))
    return { value: plan };
  const off = RemoteOff.safeParse(completed(await read('work.status', { ref: plan.ref })));
  if (!off.success) return { value: plan };
  const asked = await read('work.remoteControl', { ref: plan.ref });
  const refused = Refused.safeParse(completed(asked));
  if (refused.success && refused.data.reason === 'unsupported') return { value: plan };
  if (refused.success) return withheld(refused.data.detail);
  if (asked.kind !== 'completed') return withheld('Remote Control could not be requested.');
  if (
    Unchanged.safeParse(completed(asked)).success &&
    !RemoteOn.safeParse(completed(await read('work.status', { ref: plan.ref }))).success
  )
    return withheld(
      `Remote Control is turned off for ${plan.ref.id} in Claude Desktop, so HyperNeo leaves it off. Turn it on there to follow this session from the phone.`
    );
  for (let poll = 0; poll < FOLLOW_POLLS; poll++) {
    if (RemoteOn.safeParse(completed(await read('work.status', { ref: plan.ref }))).success)
      return { value: plan };
    await (sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))))(
      FOLLOW_POLL_MS
    );
  }
  return withheld(
    `Remote Control was requested for ${plan.ref.id} but is not on yet, so no link was returned. Native approval in Claude Desktop may be pending.`
  );
}

async function restoreArchived(ref: WorkRef, read: Read) {
  const outcome = completed(await read('neo.session.unarchive', { ref }));
  if (Restored.safeParse(outcome).success) return null;
  const refused = Refused.safeParse(outcome).data;
  return withheld(
    ['This session is archived and could not be restored.', refused?.detail]
      .filter(Boolean)
      .join(' ')
  );
}

async function answerWithin<T>(answer: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
  }
}

async function checkedRemoteControl(
  ref: WorkRef,
  current: z.infer<typeof WorkSummarySchema>,
  read: Read,
  follow?: boolean,
  restore?: boolean
) {
  if (!follow)
    return {
      remoteControl: typeof current.remoteControl === 'string' ? current.remoteControl : undefined,
      remoteControlDetail: current.remoteControlDetail,
      link: null,
    };
  const open = async () =>
    (current.archived && restore ? await restoreArchived(ref, read) : null) ??
    (await read('work.remoteControl', { ref }));
  const outcome = await answerWithin(open(), FOLLOW_ANSWER_MS);
  if (!outcome)
    return withheld(
      'Remote Control is still turning on for this session. Tap Open again in a moment.',
      ref
    );
  if ('reason' in outcome) return outcome;
  if (outcome.kind === 'failed')
    return withheld(
      'Could not check Remote Control for this session.',
      outcome.code === 'execution_failed' ? ref : undefined
    );
  const refused = Refused.safeParse(outcome.value).data;
  if (refused?.reason === 'unreachable')
    return withheld('Could not reach the daemon that owns this session.', ref);
  if (refused)
    return withheld(
      refused.detail,
      isRetryableRemoteControlFailure(refused.reason) ? ref : undefined
    );
  const ensured = Checked.safeParse(outcome.value).data?.value;
  if (!ensured || !('state' in ensured))
    return { remoteControl: 'connecting' as const, link: null };
  if (ensured.state !== 'on') return { remoteControl: ensured.state, link: null };
  return isClaudeRemoteControlUrl(ensured.url)
    ? { remoteControl: 'on' as const, link: ensured.url }
    : { remoteControl: 'connecting' as const, link: null };
}

export const readNeoSessionSource = (superpipe({})('neo.session.open-source') as PipelineAPI)
  .input(['session', 'getLocal', 'read', 'follow', 'sleep', 'checkedDesktop', 'restore'])
  .pipe(
    (session: string | WorkRef, getLocal: (id: string) => Session | null): Plan => {
      const ref = typeof session === 'string' ? sessionWorkerRef(session, false) : session;
      const local = ref.adapter === 'hyperneo' && !ref.daemon ? getLocal(ref.id) : null;
      const bare = typeof session === 'string' && !session.includes(':') && !local;
      return bare && ref.id.startsWith('local_')
        ? { ref: { adapter: 'claude-desktop', id: ref.id }, local, bare: false }
        : { ref, local, bare };
    },
    ['session', 'getLocal'],
    'target'
  )
  .pipe(
    async (plan: Plan, read: Read) => {
      if (!plan.bare) return { value: plan };
      const result = await read('work.find', {
        idPrefix: plan.ref.id,
        includeClosed: true,
        localOnly: true,
        limit: 50,
      });
      const found = FindWorkResultSchema.safeParse(
        result.kind === 'completed' ? result.value : null
      );
      if (!found.success || found.data.more || found.data.unreachable.length)
        return failed('unavailable');
      const matches = [
        ...new Map(
          found.data.places
            .flatMap((place) => place.work)
            .filter((work) => work.ref.id === plan.ref.id && !work.ref.daemon)
            .map((work) => [JSON.stringify(work.ref), work])
        ).values(),
      ];
      return matches.length === 1
        ? { value: { ...plan, ref: matches[0].ref, match: matches[0] } }
        : failed(matches.length ? 'unavailable' : 'not_found');
    },
    ['target', 'read'],
    'result:target'
  )
  .pipe(
    turnRemoteControlOn,
    ['target', 'follow', 'read', 'sleep', 'checkedDesktop'],
    'result:target'
  )
  .pipe(
    async (
      { ref, local, match }: Plan,
      read: Read,
      follow?: boolean,
      checkedDesktop?: boolean,
      restore?: boolean
    ) => {
      if (local)
        return {
          value: {
            status: 'found',
            source: {
              ...workerIdentity(ref, local.title),
              provider: local.config.provider ?? 'hyperneo',
              link: neoSafeSessionLink(`/session/${local.id}`, false),
            },
          },
        };
      const status = completed(await read('work.status', { ref }));
      const current =
        Current.safeParse(status).data?.value ??
        (Busy.safeParse(status).success
          ? (!follow && ref.adapter === 'codex-desktop' && match) || (await findWork(ref, read))
          : undefined);
      if (!current)
        return failed(
          z.object({ ok: z.literal(false), reason: z.literal('not_found') }).safeParse(status)
            .success
            ? 'not_found'
            : 'unavailable'
        );
      const identity = {
        ...workerIdentity(ref, current.title),
        provider: workerEngine(ref.adapter),
      };
      if (checkedDesktop && ref.adapter === 'claude-desktop') {
        const checked = await checkedRemoteControl(ref, current, read, follow, restore);
        if ('reason' in checked) return checked;
        return {
          value: {
            status: 'found',
            source: { ...identity, ...checked },
          },
        };
      }
      const remoteControl = ref.adapter === 'claude-desktop' ? current.remoteControl : undefined;
      const remoteLink = neoSafeSessionLink(current.remoteLink, true);
      return {
        value: {
          status: 'found',
          source: {
            ...identity,
            ...(remoteControl === undefined ? {} : { remoteControl }),
            ...(current.attach ? { attach: current.attach } : {}),
            link:
              (remoteControl ? remoteLink : null) ??
              neoSafeSessionLink(current.link, !!ref.daemon) ??
              (remoteControl === false ? null : remoteLink),
          },
        },
      };
    },
    ['target', 'read', 'follow', 'checkedDesktop', 'restore'],
    'result:target'
  )
  .endAsync('target') as (
  session: string | WorkRef,
  getLocal: (id: string) => Session | null,
  read: Read,
  follow?: boolean,
  sleep?: Sleep,
  checkedDesktop?: boolean,
  restore?: boolean
) => Promise<Outcome>;
