import { neoDerivedId } from '../derived-id.ts';
import { coveredNeoAttention } from './coverage.ts';
import type { NeoAttentionEvent, NeoAttentionKind } from './decide.ts';
import { NEO_TURN_LIST_BUDGET, NEO_TURN_REPEAT } from './turn-list.ts';

type Condition = Pick<NeoAttentionEvent, 'kind' | 'subject' | 'since'>;
type AttentionLine = Condition & {
  text: string;
  covered: boolean;
  cardWaitProgress?: boolean;
};
type Level = 1 | 2 | 3 | 4;

type HeldVersion = { id: string; version: { jobId: string; payloadHash: string } };
export type HeldNeoAttention = AttentionLine & HeldVersion & { level: Level; heldAt: number };
export type ScannedNeoAttention = AttentionLine & { ladder?: NeoAttentionKind['ladder'] };
export type NeoRoundTold = Condition & { times: number; toldAt: number };

type Trigger = { busy: boolean; settled: boolean; p1?: boolean };
type RoundLine = Condition & { level: Level; text: string; timesBefore?: number };
type RoundPlan = {
  consume: HeldVersion[];
  told: NeoRoundTold[];
  message: { uuid: string; text: string } | null;
};

const BUSY_GRACE = 30 * 60_000;
const LEVELS = [1, 2, 3, 4] as const;
const LEVEL_NAMES = {
  1: 'Decide now',
  2: 'Progress',
  3: 'Stuck',
  4: 'For the record',
};

const subjectKey = ({ subject }: Condition) => JSON.stringify([subject.type, subject.id]);
const conditionKey = ({ kind, subject }: Condition) =>
  JSON.stringify([kind, subject.type, subject.id]);
const covered = (item: AttentionLine) =>
  coveredNeoAttention(item.kind, item.covered, item.cardWaitProgress);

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

function renderNeoRound(lines: readonly RoundLine[], maxStepBytes?: number) {
  const omitted = new Set<string>();
  const sections = ['# Neo attention round'];
  for (const level of LEVELS) {
    const groups = new Map<string, string[]>();
    for (const item of lines) {
      if (item.level !== level) continue;
      const key = subjectKey(item);
      const group = groups.get(key) ?? [`### ${item.subject.type} ${item.subject.id}`];
      const times = item.timesBefore ?? 0;
      const detail =
        level === 3
          ? ` (told ${times} ${times === 1 ? 'time' : 'times'} before this round; since ${absolute(item.since)})`
          : ` (since ${absolute(item.since)})`;
      group.push(`- ${item.text.trim().replace(/\r?\n/g, '\n  ')}${detail}`);
      groups.set(key, group);
    }
    if (!groups.size) continue;
    sections.push(`## P${level} · ${LEVEL_NAMES[level]}`);
    let used = Buffer.byteLength(sections.join('\n\n'));
    let remaining = groups.size;
    for (const [key, group] of groups) {
      const text = group.join('\n');
      const size = 2 + Buffer.byteLength(text);
      const overflow = `${remaining} more not shown.`;
      remaining--;
      const reserve = remaining ? 2 + Buffer.byteLength(`${remaining} more not shown.`) : 0;
      if (maxStepBytes !== undefined && (omitted.size || used + size + reserve > maxStepBytes)) {
        if (!omitted.size) sections.push(overflow);
        omitted.add(key);
      } else {
        sections.push(text);
        used += size;
      }
    }
  }
  return { text: sections.join('\n\n'), omitted };
}

function planRound(
  rows: readonly HeldNeoAttention[],
  scanned: readonly ScannedNeoAttention[],
  told: readonly NeoRoundTold[],
  trigger: Trigger,
  now: number,
  maxStepBytes?: number
): RoundPlan {
  const ordered = sortBy(rows, (row) => JSON.stringify(heldIdentity(row)));
  const dropped = new Set(ordered.filter(covered));
  const pending = ordered.filter((row) => !dropped.has(row));
  const urgent = new Set(pending.filter((row) => row.level === 1).map(subjectKey));
  const included = pending.filter((row) => row.level !== 3 || !urgent.has(subjectKey(row)));
  const history = new Map(told.map((item) => [conditionKey(item), item]));
  const due = sortBy(scanned, conditionKey).flatMap((item) => {
    if (covered(item) || urgent.has(subjectKey(item))) return [];
    const previous = history.get(conditionKey(item));
    const dueSince = dueAt(item, previous);
    if (dueSince > now) return [];
    const times = previous?.since === item.since ? previous.times : 0;
    return [{ item, dueSince, times }];
  });

  const mayStart = (readySince: number) =>
    trigger.settled || !trigger.busy || now - readySince > BUSY_GRACE;
  const sends =
    urgent.size > 0 ||
    included.some((row) => (row.level === 2 || row.level === 3) && mayStart(row.heldAt)) ||
    due.some(({ dueSince }) => mayStart(dueSince));

  const consumed = new Set(sends ? [...dropped, ...included] : dropped);
  const consume = ordered
    .filter((row) => consumed.has(row))
    .map(({ id, version }) => ({ id, version }));
  if (!sends) return { consume, told: [], message: null };

  const scannedLines = (
    maxStepBytes === undefined ? due : due.toSorted((a, b) => a.dueSince - b.dueSince)
  ).map(({ item, times }) => ({ ...item, level: 3 as const, timesBefore: times }));
  const lines =
    maxStepBytes === undefined
      ? sortBy<RoundLine>([...included, ...scannedLines], subjectKey)
      : scannedLines;
  const { text, omitted } = renderNeoRound(lines, maxStepBytes);
  const bumps = due
    .filter(({ item }) => !omitted.has(subjectKey(item)))
    .map(({ item: { kind, subject, since }, times }) => ({
      kind,
      subject,
      since,
      times: times + 1,
      toldAt: now,
    }));
  if (!consume.length && !bumps.length) return { consume, told: [], message: null };
  const uuid = neoDerivedId(
    JSON.stringify(['neo-attention-round', consume.map(heldIdentity), bumps.map(toldIdentity)])
  );
  return { consume, told: bumps, message: { uuid, text } };
}

export const planNeoRound = (
  rows: readonly HeldNeoAttention[],
  scanned: readonly ScannedNeoAttention[],
  told: readonly NeoRoundTold[],
  trigger: Trigger,
  now: number
) => planRound(rows, scanned, told, trigger, now);

export const planNeoStepRound = (
  scanned: readonly ScannedNeoAttention[],
  told: readonly NeoRoundTold[],
  trigger: Trigger,
  now: number
) => planRound([], scanned, told, trigger, now, NEO_TURN_LIST_BUDGET);
