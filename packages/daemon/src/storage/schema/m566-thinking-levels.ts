import { decodeLegacyThinking } from '@hyperneo/shared/thinking';
import superpipe, { type PipelineAPI } from 'superpipe';
import { asRecord } from '../../lib/record.ts';
import type { Database } from '../sqlite-compat.ts';

type JsonEdit = (value: unknown) => void;

export const level = (value: string) => decodeLegacyThinking(value, 'level') ?? 'off';
const effort = (value: string) => decodeLegacyThinking(value, 'effort') ?? value;

export function rewriteLevel(value: unknown): void {
  const record = asRecord(value);
  if (typeof record?.thinkingLevel === 'string') record.thinkingLevel = level(record.thinkingLevel);
}

function rewriteEffort(value: unknown): void {
  const record = asRecord(value);
  if (typeof record?.effort === 'string') record.effort = effort(record.effort);
}

function rewriteTarget(value: unknown): void {
  if (asRecord(value)?.adapter === 'hyperneo') rewriteEffort(value);
}

export function rewriteLevels(value: unknown): void {
  if (Array.isArray(value)) value.forEach(rewriteLevel);
}

function rewritePreference(value: unknown): void {
  rewriteLevel(value);
  rewriteLevels(asRecord(value)?.fallbacks);
}

function rewriteSettings(value: unknown): void {
  rewriteLevel(value);
  const settings = asRecord(value);
  rewriteLevels(settings?.fallbackModels);
  rewriteLevels(settings?.desktopControlModels);
  Object.values(asRecord(settings?.modelFallbackMap) ?? {}).forEach(rewriteLevels);
  const neo = asRecord(settings?.neo);
  rewritePreference(neo?.preferences);
  rewritePreference(asRecord(neo?.front)?.model);
}

export function editJson(raw: string, edit: JsonEdit): string | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const before = JSON.stringify(value);
  edit(value);
  const after = JSON.stringify(value);
  return before === after ? undefined : after;
}

function tableExists(db: Database, table: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table);
}

export function rewriteJson(db: Database, table: string, column: string, edit: JsonEdit): void {
  const rows = db.query<{ row: number; raw: string }, []>(
    `SELECT rowid AS row, ${column} AS raw FROM ${table} WHERE ${column} IS NOT NULL`
  );
  const update = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`);
  for (const { row, raw } of rows.iterate()) {
    const rewritten = editJson(raw, edit);
    if (rewritten !== undefined) update.run(rewritten, row);
  }
}

function rewriteSessionsAndSettings(db: Database): void {
  if (tableExists(db, 'sessions')) {
    rewriteJson(db, 'sessions', 'config', rewriteLevel);
    rewriteJson(db, 'sessions', 'metadata', (value) => {
      const metadata = asRecord(value);
      rewriteLevel(metadata?.pendingModelSwitch);
      rewriteLevels(metadata?.desktopControlChain);
    });
  }
  if (tableExists(db, 'global_settings'))
    rewriteJson(db, 'global_settings', 'settings', rewriteSettings);
}

function rewriteGoalsAndTodos(db: Database): void {
  rewriteJson(db, 'neo_goals', 'planner', rewriteEffort);
  rewriteJson(db, 'neo_goals', 'sink', (value) =>
    rewriteTarget(asRecord(asRecord(value)?.settings)?.target)
  );
  rewriteJson(db, 'neo_todo_sessions', 'target', rewriteTarget);
}

const rewriteSavedThinking = (superpipe({})('database.migrate.thinking-levels') as PipelineAPI)
  .input(['db'])
  .pipe(rewriteSessionsAndSettings, 'db', 'sessionsAndSettings')
  .pipe(rewriteGoalsAndTodos, 'db', 'goalsAndTodos')
  .end('goalsAndTodos') as (db: Database) => void;

export function runMigration566(db: Database): void {
  db.transaction(() => rewriteSavedThinking(db))();
}
