import { neoDerivedId } from '../derived-id.ts';
import type { MessageContent } from '@hyperneo/shared';
import { WORK_HANDOFF_ATTENTION } from '../../mailbox/entry.ts';
import { coveredNeoAttention } from './coverage.ts';
import type { NeoAttentionEvent, NeoAttentionKind, NeoAttentionLevel } from './decide.ts';
import { NEO_TURN_LIST_BUDGET, NEO_TURN_REPEAT } from './turn-list.ts';

type Condition = Pick<NeoAttentionEvent, 'kind' | 'subject' | 'since'>;
type AttentionLine = Condition & {
  text: string;
  matterId?: string;
  chore?: boolean;
  covered: boolean;
  cardWaitProgress?: boolean;
  details?: MessageContent[];
};
type Level = NeoAttentionLevel;

export type HeldVersion = { id: string; version: { jobId: string; payloadHash: string } };
export type HeldNeoAttention = AttentionLine &
  HeldVersion & {
    level: Level;
    heldAt: number;
    repeats?: boolean;
    workerReport?: boolean;
    preserveText?: boolean;
    handed?: number;
  };
export type ScannedNeoAttention = AttentionLine & {
  ladder?: NeoAttentionKind['ladder'];
  waitingSince?: number;
};
export type NeoRoundTold = Condition & { times: number; toldAt: number };

type Trigger = { busy: boolean; settled: boolean; p1?: boolean; helperOnly?: boolean };
export type CloneState = {
  running: boolean;
  held: ReadonlySet<string>;
  free(matterId: string): boolean;
};
export type NeoCloneRecord = { told: NeoRoundTold[]; consume: HeldVersion[] };
export type NeoCloneBatch = NeoCloneRecord & {
  text: string;
  content?: MessageContent[];
  matters: string[];
};
export type HandedScan = Condition & { text: string; heldAt: number };
type RoundLine = Condition & {
  level: Level;
  text: string;
  matterId?: string;
  chore?: boolean;
  timesBefore: number;
  readyAt: number;
  details?: MessageContent[];
  workerReport?: boolean;
  preserveText?: boolean;
  handed?: number;
};
type RoundPlan = {
  consume: HeldVersion[];
  told: NeoRoundTold[];
  matters?: string[];
  message: {
    uuid: string;
    text: string;
    content?: MessageContent[];
    workerReports?: string[];
    legacyNotes?: true;
  } | null;
  clone?: NeoCloneBatch & { uuid: string; store: HandedScan[] };
  nextWakeAt?: number;
  rerun?: boolean;
  waiting: [string, number][];
};

const BATCH_WAIT = 10 * 60_000;
const BACKLOG_SIZE = 5;
const BACKLOG_WAIT = 5 * 60_000;

const LEVEL_NAMES = {
  1: 'Decide now',
  2: 'Progress',
  3: 'Stuck',
  4: 'For the record',
};

const subjectKey = ({ subject }: Condition) => JSON.stringify([subject.type, subject.id]);
const attentionSubject = ({ subject }: Condition) =>
  JSON.stringify([subject.type === 'step' ? 'todo' : subject.type, subject.id]);
const conditionKey = ({ kind, subject }: Condition) =>
  JSON.stringify([kind, subject.type, subject.id]);
export const episodeKey = (item: Condition) => JSON.stringify([conditionKey(item), item.since]);
const covered = (item: AttentionLine & { handed?: number }) =>
  !item.handed && coveredNeoAttention(item.kind, item.covered, item.cardWaitProgress);

const isStuck = (item: Condition) => item.kind === 'todo.blocked' || item.kind === 'todo.stalled';
const isUrgent = (line: RoundLine) => line.level === 1 || (isStuck(line) && !line.timesBefore);
const deadline = (line: RoundLine) => (line.level === 4 ? Infinity : line.readyAt + BATCH_WAIT);

const isChore = (line: RoundLine) =>
  !isUrgent(line) &&
  (line.chore || !!line.handed) &&
  (line.handed ?? 0) < 2 &&
  (line.level === 2 || line.level === 3) &&
  (line.subject.type === 'todo' || line.subject.type === 'step') &&
  !!line.matterId;

const mattersOf = (lines: readonly Pick<AttentionLine, 'matterId'>[]) => [
  ...new Set(lines.flatMap(({ matterId }) => matterId ?? [])),
];

const heldIdentity = ({ id, version }: HeldVersion) => [id, version.jobId, version.payloadHash];
const toldIdentity = ({ kind, subject, since, times }: NeoRoundTold) => [
  kind,
  subject.type,
  subject.id,
  since,
  times - 1,
];

function sortBy<T>(items: readonly T[], key: (item: T) => string): T[] {
  return items
    .map((item) => ({ item, key: key(item) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(({ item }) => item);
}

function dueAt(item: ScannedNeoAttention, previous: NeoRoundTold | undefined): number {
  if (previous?.since !== item.since) return item.since;
  if (item.kind === 'neo.turn_list') return previous.toldAt + NEO_TURN_REPEAT;
  const rung = item.ladder?.[previous.times - 1];
  return rung === undefined ? Infinity : item.since + rung;
}

const absolute = (time: number) => new Date(time).toISOString();

const ROUND_HEADING = '# Neo attention round';
const HANDOFF_PREVIEW_BYTES = 512;
const OVERDUE_PREVIEW_BYTES = 512;
const levelHeading = (level: Level) => `## P${level} · ${LEVEL_NAMES[level]}`;
const bytes = (value: string) => Buffer.byteLength(value);
const overflow = (remaining: number) => `\n\n${remaining} more not shown.`;

function renderRoundLine(item: RoundLine): string {
  const times = item.timesBefore;
  const told =
    item.level === 3 ? `told ${times} ${times === 1 ? 'time' : 'times'} before this round; ` : '';
  const returned =
    item.handed && item.level !== 4
      ? '; a helper had this and stopped before reporting; read the todo and its worker first'
      : '';
  const detail = ` (${told}since ${absolute(item.since)}${returned})`;
  return `- ${item.text.trim().replace(/\r?\n/g, '\n  ')}${detail}`;
}

function clipRoundLine(text: string, limit: number): string {
  const suffix = '… [truncated]';
  let remaining = limit - bytes(suffix);
  let prefix = '';
  for (const character of text) {
    remaining -= bytes(character);
    if (remaining < 0) break;
    prefix += character;
  }
  return prefix + suffix;
}

function renderNeoRound(lines: readonly RoundLine[], now: number) {
  const rank = (line: RoundLine) => (isUrgent(line) ? 0 : deadline(line) <= now ? 1 : line.level);
  const ordered = lines.toSorted((a, b) => rank(a) - rank(b) || a.readyAt - b.readyAt);
  const reserved = ordered.find((line) => rank(line) === 1);
  let urgentFull = false;
  const shown = new Set<RoundLine>();
  let text = ROUND_HEADING;
  let used = bytes(text);
  const content: MessageContent[] = [];
  let offset = 0;
  let previousLevel: Level | undefined;
  let previousSubject: string | undefined;
  for (const line of ordered) {
    if (urgentFull && isUrgent(line)) continue;
    const key = subjectKey(line);
    const newLevel = line.level !== previousLevel;
    const heading = newLevel ? `\n\n${levelHeading(line.level)}` : '';
    const label = `${line.subject.type} ${line.subject.id}`;
    const group =
      newLevel || key !== previousSubject
        ? `\n\n### ${bytes(label) > 256 ? clipRoundLine(label, 256) : label}`
        : '';
    const handoffDetails =
      line.kind === WORK_HANDOFF_ATTENTION && bytes(line.text) > HANDOFF_PREVIEW_BYTES;
    const preview = handoffDetails
      ? { ...line, text: clipRoundLine(line.text, HANDOFF_PREVIEW_BYTES) }
      : line;
    const block = `${heading}${group}\n${renderRoundLine(preview)}`;
    const remaining = ordered.length - shown.size - 1;
    const reserve = reserved && isUrgent(line) ? OVERDUE_PREVIEW_BYTES : 0;
    const limit =
      NEO_TURN_LIST_BUDGET - used - reserve - (remaining ? bytes(overflow(remaining)) : 0);
    if (bytes(block) > limit && shown.size && line !== reserved) {
      if (!reserve) break;
      urgentFull = true;
      continue;
    }
    const clipped = bytes(block) > limit;
    const visible = clipped ? clipRoundLine(block, limit) : block;
    text += visible;
    used += bytes(visible);
    const fullText = handoffDetails || (clipped && (line.workerReport || line.preserveText));
    if (fullText || line.details?.length) {
      content.push({ type: 'text', text: text.slice(offset) });
      if (fullText) content.push({ type: 'text', text: line.text });
      if (line.details) content.push(...line.details);
      offset = text.length;
    }
    shown.add(line);
    previousLevel = line.level;
    previousSubject = key;
  }
  if (shown.size < ordered.length) text += overflow(ordered.length - shown.size);
  if (offset && offset < text.length) content.push({ type: 'text', text: text.slice(offset) });
  return { text, shown, content };
}

function planRound(
  rows: readonly HeldNeoAttention[],
  scanned: readonly ScannedNeoAttention[],
  told: readonly NeoRoundTold[],
  now: number,
  stepOnly = false,
  clone?: CloneState
): RoundPlan {
  const history = new Map(told.map((item) => [conditionKey(item), item]));
  const timesBefore = (item: Condition) => {
    const previous = history.get(conditionKey(item));
    return previous?.since === item.since ? previous.times : 0;
  };
  const taken = new Set(
    mattersOf([
      ...rows.filter((row) => row.level === 1 && !covered(row)),
      ...[...rows, ...scanned].filter(
        (item) => isStuck(item) && !covered(item) && !timesBefore(item) && item.since <= now
      ),
    ])
  );
  const free = ({ matterId }: Pick<AttentionLine, 'matterId'>) =>
    !matterId || taken.has(matterId) || !clone?.held.has(matterId);
  const ordered = sortBy(rows.filter(free), (row) => JSON.stringify(heldIdentity(row)));
  const dropped = new Set(ordered.filter(covered));
  const pending = ordered.filter((row) => !dropped.has(row));
  const urgent = new Set(pending.filter((row) => row.level === 1).map(attentionSubject));
  const included = pending.filter((row) => row.level !== 3 || !urgent.has(attentionSubject(row)));
  let deferred = pending.length !== included.length;
  const stored = new Set(rows.map(episodeKey));
  const due = sortBy(scanned.filter(free), conditionKey).flatMap((item) => {
    if (stored.has(episodeKey(item)) || covered(item)) return [];
    const previous = history.get(conditionKey(item));
    const dueSince = dueAt(item, previous);
    if (dueSince > now) return [];
    if (urgent.has(attentionSubject(item))) {
      deferred = true;
      return [];
    }
    const line: RoundLine = {
      ...item,
      level: 3,
      timesBefore: timesBefore(item),
      readyAt: dueSince,
    };
    return [{ dueSince, waitingSince: item.waitingSince ?? now, line }];
  });

  const heldLines = included.map((row) => ({
    row,
    line: { ...row, timesBefore: timesBefore(row), readyAt: row.heldAt },
  }));

  const lines = stepOnly
    ? due.toSorted((a, b) => a.dueSince - b.dueSince).map(({ line }) => line)
    : sortBy([...heldLines.map(({ line }) => line), ...due.map(({ line }) => line)], subjectKey);
  const sends = lines.some(isUrgent) || lines.some((line) => deadline(line) <= now);
  const chores = [
    ...heldLines.map(({ row, line }) => ({ line, since: row.heldAt })),
    ...due.map(({ line, waitingSince }) => ({ line, since: waitingSince })),
  ].filter(({ line }) => isChore(line));
  const behind =
    !clone?.running &&
    (chores.length > BACKLOG_SIZE || chores.some(({ since }) => now - since >= BACKLOG_WAIT));
  const forClone = (line: RoundLine) =>
    sends &&
    isChore(line) &&
    (behind || (line.level === 3 && line.timesBefore === 1)) &&
    !!clone?.free(line.matterId!);
  const toNeo = new Set(mattersOf(lines.filter((line) => line.level !== 4 && !forClone(line))));
  const takes = (line: RoundLine) => forClone(line) && !toNeo.has(line.matterId!);
  const helperLines = clone?.running ? [] : lines.filter(takes);
  const helperRound = renderNeoRound(helperLines, now);
  const handed = [...helperRound.shown];
  const given = new Set(mattersOf(handed));
  const rootLines = sends
    ? lines.filter((line) => !takes(line) && !given.has(line.matterId ?? ''))
    : [];
  const { text, content, shown } = renderNeoRound(rootLines, now);
  const delivered = heldLines.filter(({ line }) => shown.has(line) || handed.includes(line));
  const consumed = new Set([...dropped, ...delivered.map(({ row }) => row)]);
  const toClone = new Set(
    delivered.filter(({ line }) => handed.includes(line)).map(({ row }) => row)
  );
  const versions = (keep: (row: HeldNeoAttention) => boolean) =>
    ordered.filter(keep).map(({ id, version }) => ({ id, version }));
  const consume = versions((row) => consumed.has(row) && !toClone.has(row));
  const cloneConsume = versions((row) => toClone.has(row));
  const tell = (counted: ({ line: RoundLine } | { row: HeldNeoAttention; line: RoundLine })[]) => {
    const updates = new Map<string, NeoRoundTold>();
    for (const item of counted) {
      const { line } = item;
      const { kind, subject, since, timesBefore } = line;
      const key = conditionKey(line);
      const previous = updates.get(key) ?? history.get(key);
      if ('row' in item && previous && previous.since > since) continue;
      updates.set(key, { kind, subject, since, times: timesBefore + 1, toldAt: now });
    }
    return sortBy([...updates.values()], conditionKey);
  };
  const withNeo = (item: { line: RoundLine }) => !handed.includes(item.line);
  const counted = [
    ...delivered.filter(({ row }) => row.repeats),
    ...due.filter(({ line }) => shown.has(line) || handed.includes(line)),
  ];
  const bumps = tell(counted.filter(withNeo));
  const cloneTold = tell(counted.filter((item) => !withNeo(item)));
  const nextWakeAt = lines
    .filter((line) => !shown.has(line) && !handed.includes(line) && line.level !== 4)
    .map(deadline)
    .filter((at) => at > now)
    .sort((a, b) => a - b)[0];
  const waiting = due
    .filter(({ line }) => !shown.has(line) && !handed.includes(line))
    .map(({ line, waitingSince }): [string, number] => [episodeKey(line), waitingSince]);
  if (!shown.size && !handed.length)
    return { consume, told: [], message: null, nextWakeAt, waiting };
  const uuid = neoDerivedId(
    JSON.stringify([
      'neo-attention-round',
      [...consume, ...cloneConsume].map(heldIdentity),
      [...bumps, ...cloneTold].map(toldIdentity),
    ])
  );
  const workerReports = delivered.flatMap(({ row }) => (row.workerReport ? [row.id] : []));
  return {
    consume,
    told: bumps,
    nextWakeAt,
    rerun: deferred || shown.size < rootLines.length || handed.length < helperLines.length,
    waiting,
    matters: mattersOf([...shown].filter((line) => !handed.includes(line))),
    ...(handed.length && {
      clone: {
        uuid,
        text: helperRound.text,
        ...(helperRound.content.length && { content: helperRound.content }),
        matters: mattersOf(handed),
        told: cloneTold,
        consume: cloneConsume,
        store: due
          .filter(({ line }) => handed.includes(line))
          .map(({ dueSince, line: { kind, subject, since, text } }) => ({
            kind,
            subject,
            since,
            text,
            heldAt: dueSince,
          })),
      },
    }),
    message: shown.size
      ? {
          uuid,
          text,
          ...(content.length && { content }),
          ...(workerReports.length && { workerReports }),
          ...(delivered.some(({ row }) => row.preserveText) && { legacyNotes: true as const }),
        }
      : null,
  };
}

export const planNeoRound = (
  rows: readonly HeldNeoAttention[],
  scanned: readonly ScannedNeoAttention[],
  told: readonly NeoRoundTold[],
  _trigger: Trigger,
  now: number,
  clone?: CloneState
) => planRound(rows, scanned, told, now, false, clone);

export const planNeoStepRound = (
  scanned: readonly ScannedNeoAttention[],
  told: readonly NeoRoundTold[],
  _trigger: Trigger,
  now: number,
  clone?: CloneState
) => planRound([], scanned, told, now, true, clone);
