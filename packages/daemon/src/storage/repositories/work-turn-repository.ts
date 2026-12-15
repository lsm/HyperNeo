import type { WorkRef, WorkTurnFact } from '../../lib/drivers/types.ts';
import { gatewayFor } from '../db-gateway/db-gateway.ts';
import { defineDbOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';

export const workTurnRefKey = ({ adapter, daemon, id }: WorkRef) =>
  JSON.stringify({ adapter, id, ...(daemon ? { daemon } : {}) });

const urlKey = (url: string) => url.toLowerCase().replace(/^https?:\/\//, '');

export const recordWorkTurns = defineDbOp({
  name: 'work.turn.record',
  mode: 'write',
  run: (db: Database, { ref, turns }: { ref: WorkRef; turns: readonly WorkTurnFact[] }): void => {
    const write = db.prepare(`INSERT OR REPLACE INTO work_turns
      (ref, id, started_at, ended_at, ended, inputs, urls, final_urls, complete, cursor, usage)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const index = db.prepare(
      'INSERT OR IGNORE INTO work_turn_urls (url, ref, turn_id) VALUES (?, ?, ?)'
    );
    for (const turn of turns) {
      for (const url of turn.urls) index.run(urlKey(url), workTurnRefKey(ref), turn.id);
      write.run(
        workTurnRefKey(ref),
        turn.id,
        turn.startedAt,
        turn.endedAt,
        turn.ended,
        JSON.stringify(turn.inputs),
        JSON.stringify(turn.urls),
        JSON.stringify(turn.finalUrls),
        Number(turn.complete),
        turn.cursor,
        turn.usage ? JSON.stringify(turn.usage) : null
      );
    }
  },
});

type TurnRow = Omit<WorkTurnFact, 'inputs' | 'urls' | 'finalUrls' | 'complete' | 'usage'> & {
  inputs: string;
  urls: string;
  finalUrls: string;
  complete: number;
  usage: string | null;
};

export type WorkTurnMention = WorkTurnFact & {
  ref: WorkRef;
  previous: Pick<WorkTurnFact, 'id' | 'ended' | 'inputs'> | null;
};

const TURN_COLUMNS = `id, started_at AS startedAt, ended_at AS endedAt, ended, inputs, urls,
  final_urls AS finalUrls, complete, cursor, usage`;

const readTurnRow = ({ usage, ...row }: TurnRow): WorkTurnFact => ({
  ...row,
  inputs: JSON.parse(row.inputs),
  urls: JSON.parse(row.urls),
  finalUrls: JSON.parse(row.finalUrls),
  complete: !!row.complete,
  ...(usage ? { usage: JSON.parse(usage) } : {}),
});

export const readWorkTurnCursor = defineDbOp({
  name: 'work.turn.cursor',
  mode: 'read',
  run: (db: Database, ref: WorkRef) => new WorkTurnRepository(db).cursor(ref),
});

export class WorkTurnRepository {
  constructor(private readonly db: Database) {}

  record(ref: WorkRef, turns: readonly WorkTurnFact[]): Promise<void> {
    return gatewayFor(this.db).run(recordWorkTurns, { ref, turns });
  }

  cursor(ref: WorkRef): string | null {
    const row = this.db
      .prepare(`SELECT cursor FROM work_turns WHERE ref = ?
        ORDER BY json_extract(cursor, '$.seq') DESC,
          json_extract(cursor, '$.consumed') DESC LIMIT 1`)
      .get(workTurnRefKey(ref)) as { cursor: string } | null;
    return row?.cursor ?? null;
  }

  list(ref: WorkRef, interval?: { since?: number; until: number }): WorkTurnFact[] {
    const since = interval?.since;
    const lower = since === undefined ? '' : 'AND ended_at >= ?';
    const upper = interval ? 'AND ended_at < ?' : '';
    const bounds = [...(since === undefined ? [] : [since]), ...(interval ? [interval.until] : [])];
    const rows = this.db
      .prepare(
        `SELECT ${TURN_COLUMNS} FROM work_turns WHERE ref = ? ${lower} ${upper}
          ORDER BY ended_at, CASE WHEN json_valid(cursor) THEN cursor ->> '$.seq' END, cursor, id`
      )
      .all(workTurnRefKey(ref), ...bounds) as TurnRow[];
    return rows.map(readTurnRow);
  }

  mentioning(
    prefixes: readonly string[],
    runningAt: ReadonlyMap<string, number> = new Map()
  ): WorkTurnMention[] {
    const candidates = `SELECT ref, turn_id, atTime, position, url
      FROM requested CROSS JOIN work_turn_urls`;
    const find = this.db.prepare(`WITH requested AS MATERIALIZED (
        SELECT key AS position, value ->> 0 AS prefix, value ->> 1 AS atTime FROM json_each(?1)
      ), candidates AS MATERIALIZED (
        ${candidates} WHERE url >= prefix AND url < prefix || '0'
        UNION ALL
        ${candidates} WHERE url >= prefix || ':' AND url <= prefix || '\uffff'
        ORDER BY ref, turn_id
      )
      SELECT work_turns.ref AS ref, ${TURN_COLUMNS}
      FROM candidates c CROSS JOIN work_turns
      WHERE work_turns.ref = c.ref AND work_turns.id = c.turn_id
        AND (c.atTime IS NULL OR (started_at <= c.atTime AND ended_at >= c.atTime))
      ORDER BY c.position, c.url, c.ref, c.turn_id`);
    const before = this.db.prepare(`SELECT id, ended, inputs FROM work_turns
      WHERE ref = ? AND ended_at < ? ORDER BY ended_at DESC LIMIT 1`);
    const found = find.all(
      JSON.stringify(prefixes.map((url) => [urlKey(url), runningAt.get(url)]))
    ) as (TurnRow & { ref: string })[];
    const unique = new Map(found.map((row) => [`${row.ref}\n${row.id}`, row]));
    return [...unique.values()].map(({ ref, ...row }) => {
      const fact = readTurnRow(row);
      const previous = before.get(ref, fact.endedAt) as Pick<
        TurnRow,
        'id' | 'ended' | 'inputs'
      > | null;
      return {
        ...fact,
        ref: JSON.parse(ref) as WorkRef,
        previous: previous ? { ...previous, inputs: JSON.parse(previous.inputs) } : null,
      };
    });
  }
}
