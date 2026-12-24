import { sdkMessageBodyAt } from '../../../daemon/src/storage/repositories/sdk-message-body-read.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import { Database } from '../../../daemon/src/storage/sqlite-compat.ts';
import { type DbScopeType, type ScopeTableConfig, getScopeConfig } from './scope-config.ts';
import { maskCommentsAndStrings, type SqlValidationResult, validateSql } from './sql-validator.ts';

export const DEFAULT_LIMIT = 200;
export const MAX_LIMIT = 1000;
export const DEFAULT_SCOPED_COPY_BUDGET = {
  maxRows: 250_000,
  maxBytes: 128 * 1024 * 1024,
} as const;

export interface ScopedCopyBudget {
  maxRows: number;
  maxBytes: number;
}

export class ScopedCopyBudgetExceededError extends Error {
  readonly code = 'scoped_copy_budget_exceeded';

  constructor(message: string) {
    super(message);
    this.name = 'ScopedCopyBudgetExceededError';
  }
}

export interface ScopedDbQuery {
  sql: string;
  params?: unknown[];
  limit?: number;
}

export type ScopedDbQueryResult = {
  rows: Record<string, unknown>[];
  rowCount: number;
  truncated: boolean;
};

function findTopLevelKeyword(sql: string, keyword: string): number {
  const upper = sql.toUpperCase();
  const kwLen = keyword.length;
  let depth = 0;
  let inString = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];

    if (inString) {
      if (ch === "'" && i + 1 < sql.length && sql[i + 1] === "'") {
        i++;
        continue;
      }
      if (ch === "'") {
        inString = false;
      }
      continue;
    }

    if (ch === "'") {
      inString = true;
      continue;
    }
    if (ch === '(') {
      depth++;
      continue;
    }
    if (ch === ')') {
      depth--;
      continue;
    }

    if (depth === 0 && upper.slice(i, i + kwLen) === keyword) {
      const beforeOk = i === 0 || /\s/.test(sql[i - 1]);
      const afterChar = i + kwLen < sql.length ? sql[i + kwLen] : ' ';
      const afterOk = i + kwLen >= sql.length || /\s/.test(afterChar) || afterChar === '(';
      if (beforeOk && afterOk) return i;
    }
  }

  return -1;
}
function stripLimit(sql: string): { sql: string; userLimit?: number } {
  const limitPos = findTopLevelKeyword(sql, 'LIMIT');
  if (limitPos === -1) return { sql };

  const afterLimit = sql.slice(limitPos + 5).trim();
  const match = afterLimit.match(/^(\d+)/);
  const userLimit = match ? Number.parseInt(match[1], 10) : undefined;

  return { sql: sql.slice(0, limitPos).trimEnd(), userLimit };
}
function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function buildTableScopeFilter(
  config: ScopeTableConfig,
  scopeValue: string
): { whereClause: string; params: unknown[] } {
  if (config.scopeColumn) {
    return { whereClause: `${quoteIdent(config.scopeColumn)} = ?`, params: [scopeValue] };
  }

  if (config.scopeLike) {
    const { column, patternPrefix, patternSuffix } = config.scopeLike;
    return {
      whereClause: `${quoteIdent(column)} LIKE ?`,
      params: [`${patternPrefix}${scopeValue}${patternSuffix}`],
    };
  }

  if (config.scopeJoin) {
    const join = config.scopeJoin;
    const inner = `${quoteIdent(join.localColumn)} IN (SELECT ${quoteIdent(join.joinPkColumn)} FROM ${quoteIdent(join.joinTable)} WHERE ${quoteIdent(join.scopeColumn)}`;
    if (join.likePrefix !== undefined) {
      return {
        whereClause: `${inner} LIKE ?)`,
        params: [`${join.likePrefix}${scopeValue}${join.likeSuffix ?? ''}`],
      };
    }
    return { whereClause: `${inner} = ?)`, params: [scopeValue] };
  }

  return { whereClause: '', params: [] };
}

interface ScratchColumn {
  name: string;
  type: string;
}

function readableColumns(db: Database, config: ScopeTableConfig): ScratchColumn[] {
  const info = db.query(`PRAGMA table_xinfo(${quoteIdent(config.tableName)})`).all() as Array<{
    name: string;
    type: string;
    hidden: number;
  }>;
  const blacklisted = new Set(config.blacklistedColumns);
  return info
    .filter((c) => c.hidden !== 1 && !blacklisted.has(c.name))
    .map((c) => ({ name: c.name, type: c.type }));
}

function enableBigInts(stmt: unknown): void {
  const s = stmt as {
    safeIntegers?: (value: boolean) => void;
    setReadBigInts?: (value: boolean) => void;
  };
  s.safeIntegers?.(true);
  s.setReadBigInts?.(true);
}

const CONNECTION_STATE_FUNCTIONS = /\b(?:changes|total_changes|last_insert_rowid)\s*\(/i;

interface ScopedQueryAdmission {
  validation: SqlValidationResult;
  configMap: Map<string, ScopeTableConfig>;
}

export function validateScopedSql(
  sql: string
): { value: SqlValidationResult } | { reason: string } {
  const validation = validateSql(sql);
  return validation.valid ? { value: validation } : { reason: validation.error ?? 'Invalid SQL' };
}

export function admitScopedTables(
  validation: SqlValidationResult,
  scopeType: DbScopeType,
  configs: ScopeTableConfig[]
): { value: ScopedQueryAdmission } | { reason: string } {
  const configMap = new Map(configs.map((config) => [config.tableName, config]));
  const denied = validation.tableRefs.find((tableRef) => !configMap.has(tableRef));
  return denied
    ? { reason: `Table "${denied}" is not accessible in ${scopeType} scope` }
    : { value: { validation, configMap } };
}

export function admitConnectionIndependentQuery(
  sql: string,
  admission: ScopedQueryAdmission
): { value: ScopedQueryAdmission } | { reason: string } {
  return CONNECTION_STATE_FUNCTIONS.test(maskCommentsAndStrings(sql))
    ? {
        reason:
          'Query cannot be scoped: changes(), total_changes() and last_insert_rowid() report connection state, which is not meaningful for a scoped read',
      }
    : { value: admission };
}

const admitScopedQuery = (superpipe({})('admit-scoped-db-query') as PipelineAPI)
  .input(['sql', 'scopeType', 'configs'])
  .pipe(validateScopedSql, 'sql', 'result:admission')
  .pipe(admitScopedTables, ['admission', 'scopeType', 'configs'], 'result:admission')
  .pipe(admitConnectionIndependentQuery, ['sql', 'admission'], 'result:admission')
  .end('admission') as (
  sql: string,
  scopeType: DbScopeType,
  configs: ScopeTableConfig[]
) => ScopedQueryAdmission | string;

function normalizeBigInts(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (typeof value !== 'bigint') {
      out[key] = value;
      continue;
    }
    const asNumber = Number(value);
    out[key] = Number.isSafeInteger(asNumber) ? asNumber : value.toString();
  }
  return out;
}

function constraintClauses(
  source: Database,
  config: ScopeTableConfig,
  present: Set<string>
): string[] {
  const clauses: string[] = [];
  const info = source.query(`PRAGMA table_xinfo(${quoteIdent(config.tableName)})`).all() as Array<{
    name: string;
    pk: number;
  }>;
  const pk = info
    .filter((c) => c.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((c) => c.name);
  if (pk.length > 0 && pk.every((c) => present.has(c))) {
    clauses.push(`PRIMARY KEY (${pk.map(quoteIdent).join(', ')})`);
  }

  const indexes = source
    .query(`PRAGMA index_list(${quoteIdent(config.tableName)})`)
    .all() as Array<{ name: string; origin: string }>;
  for (const index of [...indexes].reverse()) {
    if (index.origin !== 'u') continue;
    const columns = (
      source.query(`PRAGMA index_info(${quoteIdent(index.name)})`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    if (columns.length > 0 && columns.every((c) => present.has(c))) {
      clauses.push(`UNIQUE (${columns.map(quoteIdent).join(', ')})`);
    }
  }

  return clauses;
}

function copySourceIndexes(
  source: Database,
  scratch: Database,
  tableName: string,
  fallbackColumn: string
): void {
  const indexes = source
    .query(
      `SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`
    )
    .all(tableName) as Array<{ sql: string }>;
  for (const index of indexes) {
    try {
      scratch.exec(index.sql);
    } catch {
      const name = /CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?(\S+)/i.exec(
        index.sql
      )?.[1];
      if (!name) continue;
      try {
        scratch.exec(
          `CREATE INDEX ${name} ON ${quoteIdent(tableName)} (${quoteIdent(fallbackColumn)})`
        );
      } catch {
        continue;
      }
    }
  }
}

function materializeScopedTable(
  source: Database,
  scratch: Database,
  config: ScopeTableConfig,
  scopeValue: string,
  copyState: { rows: number; budget: ScopedCopyBudget }
): void {
  const columns = readableColumns(source, config);
  if (columns.length === 0) return;

  const filter = buildTableScopeFilter(config, scopeValue);
  const where = filter.whereClause ? ` WHERE ${filter.whereClause}` : '';
  const names = columns.map((c) => c.name);
  const projection = names
    .map((name) =>
      config.tableName === 'sdk_messages' && name === 'sdk_message'
        ? `${sdkMessageBodyAt('sdk_messages.rowid')} AS ${quoteIdent(name)}`
        : quoteIdent(name)
    )
    .join(', ');
  const table = quoteIdent(config.tableName);

  let withRowid = true;
  const select = (cols: string) => {
    const stmt = source.query(`SELECT ${cols} FROM ${table}${where}`);
    enableBigInts(stmt);
    return stmt;
  };
  let sourceRows;
  try {
    sourceRows = select(`rowid AS _dbq_rowid, ${projection}`);
  } catch {
    withRowid = false;
    sourceRows = select(projection);
  }

  const declaration = columns
    .map((c) => (c.type ? `${quoteIdent(c.name)} ${c.type}` : quoteIdent(c.name)))
    .join(', ');
  const constraints = constraintClauses(source, config, new Set(names));
  scratch.exec(`CREATE TABLE ${table} (${[declaration, ...constraints].join(', ')})`);
  copySourceIndexes(source, scratch, config.tableName, names[0]);

  const targets = withRowid ? ['rowid', ...names] : names;
  const insert = scratch.query(
    `INSERT INTO ${table} (${targets.map(quoteIdent).join(', ')}) VALUES (${targets.map(() => '?').join(', ')})`
  );
  enableBigInts(insert);
  const rows = sourceRows.iterate(...(filter.params as [])) as IterableIterator<
    Record<string, unknown>
  >;
  scratch.exec('BEGIN');
  try {
    for (const row of rows) {
      copyState.rows += 1;
      if (copyState.rows > copyState.budget.maxRows) {
        throw new ScopedCopyBudgetExceededError(
          `Scoped copy resource budget exceeded: more than ${copyState.budget.maxRows} rows were required. Prune historical rows in this scope before retrying.`
        );
      }
      const values = names.map((c) => row[c]);
      insert.run(...((withRowid ? [row._dbq_rowid, ...values] : values) as []));
    }
    scratch.exec('COMMIT');
  } catch (err) {
    scratch.exec('ROLLBACK');
    throw err;
  } finally {
    rows.return?.();
  }
}

function isSqliteFullError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as Error & { code?: unknown }).code;
  return code === 'SQLITE_FULL' || /database or disk is full/i.test(error.message);
}

function applyScopedCopyByteBudget(scratch: Database, maxBytes: number): void {
  const row = scratch.query('PRAGMA page_size').get() as { page_size?: number } | null;
  const pageSize = row?.page_size ?? 4096;
  const maxPages = Math.max(1, Math.floor(maxBytes / pageSize));
  scratch.exec(`PRAGMA max_page_count = ${maxPages}`);
}

export function runScopedQuery(
  db: Database,
  scopeType: DbScopeType,
  scopeValue: string,
  query: ScopedDbQuery,
  copyBudget: ScopedCopyBudget = DEFAULT_SCOPED_COPY_BUDGET
): ScopedDbQueryResult {
  const { sql, params = [], limit } = query;

  const configs = getScopeConfig(scopeType);
  const admission = admitScopedQuery(sql, scopeType, configs);
  if (typeof admission === 'string') throw new Error(admission);
  const { validation, configMap } = admission;

  const cappedLimit = Math.min(limit ?? DEFAULT_LIMIT, MAX_LIMIT);
  const { sql: strippedSql, userLimit: existingLimit } = stripLimit(sql);
  const effectiveLimit = Math.min(cappedLimit, existingLimit ?? MAX_LIMIT);

  const scratch = new Database('');
  applyScopedCopyByteBudget(scratch, copyBudget.maxBytes);
  scratch.exec('PRAGMA case_sensitive_like = ON');
  const copyState = { rows: 0, budget: copyBudget };
  try {
    db.exec('BEGIN DEFERRED');
    try {
      for (const tableRef of new Set(validation.tableRefs)) {
        const config = configMap.get(tableRef);
        if (config) materializeScopedTable(db, scratch, config, scopeValue, copyState);
      }
    } finally {
      db.exec('COMMIT');
    }

    const read = scratch.query(`SELECT * FROM (${strippedSql}) LIMIT ${effectiveLimit}`);
    enableBigInts(read);
    const rows = (read.all(...(params as [])) as Record<string, unknown>[]).map(normalizeBigInts);

    return { rows, rowCount: rows.length, truncated: rows.length >= effectiveLimit };
  } catch (err) {
    if (err instanceof ScopedCopyBudgetExceededError) throw err;
    if (isSqliteFullError(err)) {
      throw new ScopedCopyBudgetExceededError(
        `Scoped copy resource budget exceeded: temporary storage exceeded ${copyBudget.maxBytes} bytes. Prune historical rows in this scope before retrying.`
      );
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Query execution error: ${message}`);
  } finally {
    scratch.close();
  }
}
