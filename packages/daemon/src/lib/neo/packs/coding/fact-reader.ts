import type { Database } from '../../../../storage/sqlite-compat.ts';

type FactRow = {
  fact_revision: number;
  observation_revision: number;
  value_json: string | null;
  observed_at: number | null;
  attempted_at: number;
  reason: 'failed' | null;
};

type FactTable =
  | { table: 'pack_coding_ref_facts'; key: 'subject' }
  | { table: 'pack_coding_work_facts'; key: 'url' };

export function factRow(db: Database, { table, key }: FactTable, subject: string): FactRow | null {
  return db.prepare(`SELECT * FROM ${table} WHERE ${key}=?`).get(subject) as FactRow | null;
}

export function viewReason<R extends string>(
  row: { reason: R | null; observed_at: number | null } | null,
  now: number,
  maxAgeMs: number
): R | 'missing' | 'stale' | null {
  if (!row) return 'missing';
  return (
    row.reason ?? (row.observed_at === null || now - row.observed_at >= maxAgeMs ? 'stale' : null)
  );
}

export function unknownView<R extends string>(
  reason: R,
  row: { observed_at: number | null; attempted_at: number } | null | undefined
) {
  return {
    status: 'unknown' as const,
    reason,
    observedAt: row?.observed_at ?? null,
    attemptedAt: row?.attempted_at ?? null,
  };
}

export function factState<V, C extends string, S extends string>(
  row: FactRow | null,
  { coverage, source }: { coverage: C; source: S; value: V | null },
  now: number,
  maxAgeMs: number
) {
  const reason = viewReason(row, now, maxAgeMs);
  return {
    factRevision: row?.fact_revision ?? 0,
    observationRevision: row?.observation_revision ?? 0,
    coverage,
    view: reason
      ? unknownView(reason, row)
      : {
          status: 'known' as const,
          value: JSON.parse(row!.value_json!) as V,
          observedAt: row!.observed_at!,
          source,
        },
  };
}

export function writeFact(
  db: Database,
  { table, key }: FactTable,
  subject: string,
  before: FactRow | null,
  value: object | null,
  revision: number,
  at: number
): void {
  const json = value ? JSON.stringify(value) : (before?.value_json ?? null);
  db.prepare(`INSERT INTO ${table}
      (${key},fact_revision,observation_revision,value_json,observed_at,attempted_at,reason)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(${key}) DO UPDATE SET
      fact_revision=excluded.fact_revision,observation_revision=excluded.observation_revision,
      value_json=excluded.value_json,observed_at=excluded.observed_at,
      attempted_at=excluded.attempted_at,reason=excluded.reason`).run(
    subject,
    (before?.fact_revision ?? 0) + (value && json !== before?.value_json ? 1 : 0),
    revision + 1,
    json,
    value ? at : (before?.observed_at ?? null),
    at,
    value ? null : 'failed'
  );
}

export function factRequests<T>() {
  const pending = new WeakMap<Database, Map<string, Promise<T>>>();
  return (db: Database) => {
    let reads = pending.get(db);
    if (!reads) {
      reads = new Map();
      pending.set(db, reads);
    }
    return reads;
  };
}

export function sharedRequest<T>(
  reads: Map<string, Promise<T>>,
  key: string,
  start: () => Promise<T>
): Promise<T> {
  const held = reads.get(key);
  if (held) return held;
  const request = start().finally(() => reads.delete(key));
  reads.set(key, request);
  return request;
}

export function factCommands<
  R extends { read(...args: never[]): unknown; observe(...args: never[]): unknown },
>(Repository: () => new (db: Database) => R) {
  return class {
    constructor(private readonly db: Database) {}

    read(...args: Parameters<R['read']>) {
      return new (Repository())(this.db).read(...args) as ReturnType<R['read']>;
    }

    observe(...args: Parameters<R['observe']>) {
      return new (Repository())(this.db).observe(...args) as ReturnType<R['observe']>;
    }
  };
}
