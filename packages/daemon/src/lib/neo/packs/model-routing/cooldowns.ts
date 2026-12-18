import superpipe, { type PipelineAPI } from 'superpipe';
import type { RateLimitHoldReason } from '@hyperneo/shared';
import { parseThinking } from '@hyperneo/shared/thinking';
import type { NeoLineRanking } from '@hyperneo/shared/usage-routing';
import type { Database } from '../../../../storage/sqlite-compat.ts';
import { gatewayFor } from '../../../../storage/db-gateway/db-gateway.ts';
import { defineDbOp, defineRepositoryOp } from '../../../../storage/db-gateway/db-op.ts';
import { getNeoPackPreference } from '../../preferences.ts';
import { type HeldLine, type HoldRule, lineHeldText, onLineHeld } from './held.ts';

export const MODEL_ROUTING_PACK = 'model-routing';

export type Cooldown = Record<string, unknown>;

export type HeldTodo = {
  todo: { id: string; title: string; named: string | null };
  worker: string;
  told: { since: number; text: string; sent: boolean } | null;
  hold: HeldLine;
};
export type RankedHold = HeldTodo & { ranking: NeoLineRanking };
export type ToldHold = { todoId: string; since: number; text: string };

const effortOf = (level: unknown) => {
  const effort = parseThinking(level);
  return effort ? { effort } : {};
};

export const waitsOnSomeone = ({ reason, manualRetry }: Cooldown) =>
  reason === 'login' || manualRetry === 1;

export function heldTodos(cooldowns: readonly Cooldown[], now: number): HeldTodo[] {
  return cooldowns.flatMap((row) => {
    const { id, title, named, worker, provider, model, reason, since, retryAt, told, toldText } =
      row;
    const live = waitsOnSomeone(row) || typeof retryAt !== 'number' || retryAt > now;
    return id !== null &&
      live &&
      typeof provider === 'string' &&
      typeof model === 'string' &&
      typeof reason === 'string' &&
      typeof since === 'number'
      ? [
          {
            todo: { id: String(id), title: String(title), named: named as string | null },
            worker: String(worker),
            told:
              typeof told === 'number'
                ? { since: told, text: String(toldText ?? ''), sent: row.sent === 1 }
                : null,
            hold: {
              line: { provider, model, harness: 'hyperneo', ...effortOf(row.thinkingLevel) },
              reason: reason as RateLimitHoldReason,
              since,
              ...(typeof retryAt === 'number' ? { retryAt } : {}),
            },
          },
        ]
      : [];
  });
}

class ModelRoutingCooldownRepository {
  constructor(private readonly db: Database) {}

  list(workers?: readonly string[]): Cooldown[] {
    return this.db
      .prepare(`SELECT t.id, t.title, t.named, x.id AS worker,
        json_extract(x.config, '$.provider') AS provider,
        json_extract(x.config, '$.model') AS model,
        json_extract(x.config, '$.thinkingLevel') AS thinkingLevel,
        json_extract(x.processing_state, '$.reason') AS reason,
        json_extract(x.processing_state, '$.since') AS since,
        json_extract(x.processing_state, '$.retryAt') AS retryAt,
        json_extract(x.processing_state, '$.manualRetry') AS manualRetry,
        json_extract(f.value_json, '$.since') AS told,
        json_extract(f.value_json, '$.text') AS toldText,
        json_extract(f.value_json, '$.sent') AS sent
      FROM sessions x
      LEFT JOIN neo_todo_sessions s ON json_valid(s.ref)
        AND json_extract(s.ref, '$.id') = x.id
        AND json_extract(s.ref, '$.adapter') = 'hyperneo' AND json_extract(s.ref, '$.daemon') IS NULL
      LEFT JOIN neo_todos t ON t.id = s.todo_id AND t.state = 'doing'
      LEFT JOIN pack_facts f ON f.todo_id = t.id AND f.pack = '${MODEL_ROUTING_PACK}' AND f.key = 'told'
      WHERE x.status NOT IN ('archived', 'ended') AND x.archived_at IS NULL
        AND json_valid(x.processing_state) AND json_valid(x.config)
        AND json_extract(x.processing_state, '$.status') = 'rate_limit_cooldown'
        ${workers ? 'AND x.id IN (SELECT value FROM json_each(?))' : ''}`)
      .all(...(workers ? [JSON.stringify(workers)] : [])) as Cooldown[];
  }
}

export const modelRoutingCooldownReads = defineRepositoryOp(
  'modelRouting.cooldownReads',
  'read',
  ModelRoutingCooldownRepository,
  ['list']
);

export const modelRoutingPreferenceReads = defineDbOp<readonly string[], Record<string, unknown>>({
  name: 'modelRouting.preferenceReads',
  mode: 'read',
  run: (db, keys) =>
    Object.fromEntries(
      keys.flatMap((key) => {
        const stored = getNeoPackPreference(
          db,
          MODEL_ROUTING_PACK,
          { kind: 'global', key: '' },
          key
        );
        return stored ? [[key, stored.value]] : [];
      })
    ),
});

export const readStoredPreferences = (db: Database, keys: readonly string[]) =>
  gatewayFor(db).run(modelRoutingPreferenceReads, keys);

export const readCooldowns = (db: Database) =>
  gatewayFor(db).call(modelRoutingCooldownReads, 'list');

type HeldLines = { ranked: readonly RankedHold[]; rules: readonly HoldRule[]; now: number };
type PlannedHold = ToldHold & { fresh: boolean };

function planHeldLines({ ranked, rules, now }: HeldLines, cooldowns: readonly Cooldown[]) {
  const current = heldTodos(cooldowns, now);
  return ranked.flatMap(({ todo, worker, hold, ranking }): PlannedHold[] => {
    const live = current.find(
      (entry) =>
        entry.todo.id === todo.id && entry.worker === worker && entry.hold.since === hold.since
    );
    if (!live) return [];
    const { told } = live;
    const notice = { todoId: todo.id, since: hold.since };
    if (told?.since === hold.since && !told.sent)
      return [{ ...notice, text: told.text, fresh: false }];
    return onLineHeld({ hold, rules, ranking, now, told: told?.since ?? null }).action === 'tellNeo'
      ? [{ ...notice, text: lineHeldText(todo, hold, ranking), fresh: true }]
      : [];
  });
}

const tellHeldLines = (superpipe({})('model-routing.tell-held-lines') as PipelineAPI)
  .input(['db', 'input'])
  .pipe(
    (db: Database, { ranked }: HeldLines) =>
      new ModelRoutingCooldownRepository(db).list(ranked.map(({ worker }) => worker)),
    ['db', 'input'],
    'cooldowns'
  )
  .pipe(planHeldLines, ['input', 'cooldowns'], 'planned')
  .pipe(
    (db: Database, planned: PlannedHold[]) => {
      for (const { todoId, since, text } of planned.filter(({ fresh }) => fresh))
        db.prepare(
          `INSERT INTO pack_facts (todo_id, pack, key, value_json) VALUES (?, '${MODEL_ROUTING_PACK}', 'told', ?)
           ON CONFLICT(todo_id, pack, key) DO UPDATE SET value_json = excluded.value_json`
        ).run(todoId, JSON.stringify({ since, text }));
    },
    ['db', 'planned']
  )
  .pipe(
    (planned: PlannedHold[]): ToldHold[] =>
      planned.map(({ todoId, since, text }) => ({ todoId, since, text })),
    'planned',
    'told'
  )
  .end('told') as (db: Database, input: HeldLines) => ToldHold[];

export const modelRoutingHeldLineWrites = defineDbOp<HeldLines, ToldHold[]>({
  name: 'modelRouting.heldLineWrites',
  mode: 'write',
  run: (db, input) => tellHeldLines(db, input),
});

export const recordHeldLines = (db: Database, input: HeldLines) =>
  gatewayFor(db).run(modelRoutingHeldLineWrites, input);
