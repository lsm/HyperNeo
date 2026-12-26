import type { PromptProvenanceInit } from '../../lib/agent/agent-session.ts';
import type { DbOp } from '../db-gateway/db-op.ts';
import type { Database as BunDatabase } from '../sqlite-compat.ts';

export interface ExtensionGitHubTables {
  watched: string;
  settings: string;
  owners: string;
}

export interface ExtensionToolDefaults {
  table: string;
  column: string;
  updatedAt(): number;
}

export interface SchemaExtension {
  id: string;
  tables(db: BunDatabase): void;
  indexes?(db: BunDatabase): void;
  baseline?: {
    statements: readonly string[];
    presentWhenTable: string;
    includes: readonly string[];
    upgradeFloor: string;
  };
  migrations?: Readonly<Record<string, (db: BunDatabase) => void>>;
  repair?(db: BunDatabase): void;
  sessionSkillVetoes?(db: BunDatabase, provenance: PromptProvenanceInit): string[];
  workspaceSources?(db: BunDatabase): { path: string; label: string }[];
  githubTables?: ExtensionGitHubTables;
  toolDefaults?: ExtensionToolDefaults;
  operations?: ReadonlyMap<string, DbOp<never, unknown>>;
}

const schemaExtensions = new Map<string, SchemaExtension>();

export function registerSchemaExtension(extension: SchemaExtension): void {
  const owner = [...schemaExtensions.values()].find((other) => other.githubTables);
  if (extension.githubTables && owner && owner.id !== extension.id) {
    throw new Error(`Extension "${owner.id}" already registered the GitHub tables`);
  }
  const defaults = [...schemaExtensions.values()].find((other) => other.toolDefaults);
  if (extension.toolDefaults && defaults && defaults.id !== extension.id) {
    throw new Error(`Extension "${defaults.id}" already registered the tool defaults`);
  }
  schemaExtensions.set(extension.id, extension);
}

export function hasSchemaExtension(id: string): boolean {
  return schemaExtensions.has(id);
}

export function createExtensionTables(db: BunDatabase): void {
  for (const extension of schemaExtensions.values()) extension.tables(db);
}

export function createExtensionIndexes(db: BunDatabase): void {
  for (const extension of schemaExtensions.values()) extension.indexes?.(db);
}

export function extensionMigration(key: string): ((db: BunDatabase) => void) | undefined {
  for (const extension of schemaExtensions.values()) {
    const migration = extension.migrations?.[key];
    if (migration) return migration;
  }
  return undefined;
}

export function runExtensionRepairs(db: BunDatabase): void {
  for (const extension of schemaExtensions.values()) extension.repair?.(db);
}

export function extensionSessionSkillVetoes(
  db: BunDatabase,
  provenance: PromptProvenanceInit
): string[] {
  return [...schemaExtensions.values()].flatMap(
    (extension) => extension.sessionSkillVetoes?.(db, provenance) ?? []
  );
}

export function extensionWorkspaceSources(db: BunDatabase): { path: string; label: string }[] {
  return [...schemaExtensions.values()].flatMap(
    (extension) => extension.workspaceSources?.(db) ?? []
  );
}

export function extensionGitHubTables(): ExtensionGitHubTables[] {
  return [...schemaExtensions.values()].flatMap((extension) => extension.githubTables ?? []);
}

export function extensionToolDefaults(): ExtensionToolDefaults | undefined {
  return [...schemaExtensions.values()].find((extension) => extension.toolDefaults)?.toolDefaults;
}

export function extensionDbOperation(name: string): DbOp<never, unknown> | undefined {
  for (const { operations } of schemaExtensions.values()) {
    const op = operations?.get(name);
    if (op) return op;
  }
  return undefined;
}

export function schemaTableExists(db: BunDatabase, table: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table);
}

export function applyExtensionBaselines(
  db: BunDatabase,
  markers: { applied(key: string): boolean; mark(key: string): void }
): void {
  for (const { id, baseline } of schemaExtensions.values()) {
    if (!baseline) continue;
    const key = `schema_baseline_${id}`;
    const present = schemaTableExists(db, baseline.presentWhenTable);
    if (present && !markers.applied(baseline.upgradeFloor)) {
      throw new Error(
        `The "${id}" tables in this database are older than the supported v0.77.0 baseline. ` +
          `Start this database once with v0.77.0 and "${id}" turned on before starting this daemon.`
      );
    }
    if (markers.applied(key)) continue;
    db.transaction(() => {
      if (!present) {
        for (const sql of baseline.statements) db.exec(sql);
        for (const included of baseline.includes) markers.mark(included);
      }
      markers.mark(key);
    })();
  }
}
