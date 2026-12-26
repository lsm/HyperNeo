import type { PromptProvenanceInit } from '../../lib/agent/agent-session.ts';
import type { CallerAccess } from '../../lib/operations/registry.ts';
import type { DbOp } from '../db-gateway/db-op.ts';
import type { Database as BunDatabase } from '../sqlite-compat.ts';

export interface ExtensionGitHubTables {
  watched: string;
  settings: string;
  owners: string;
}

export interface ExtensionToolDefaults {
  table: string;
  idColumn: 'id';
  column: string;
  updatedAtColumn: 'updated_at';
  updatedAt(): number;
}

export interface ExtensionMessageTasks {
  table: string;
  columns: readonly ['id', 'space_id', 'task_number', 'status', 'completed_at', 'updated_at'];
}

export interface ExtensionInventorySource {
  kind: string;
  table: string;
  query: string;
  visible: string;
}

export interface ExtensionSessionCondition {
  table: string;
  where: string;
}

export interface WorkAdapterTraits {
  readonly directInput?: true;
  readonly reportTool?: true;
  readonly workerName?: (title: string) => string;
}

export interface SchemaExtension {
  id: string;
  callerRoles?: Readonly<Record<string, readonly CallerAccess[]>>;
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
  githubTables?: ExtensionGitHubTables;
  toolDefaults?: ExtensionToolDefaults;
  messageTasks?: ExtensionMessageTasks;
  inventory?: readonly ExtensionInventorySource[];
  ownedSessions?: ExtensionSessionCondition;
  endedTaskSessions?: ExtensionSessionCondition;
  ownsWorkspace?(db: BunDatabase, spaceId: string, path: string): boolean;
  operations?: ReadonlyMap<string, DbOp<never, unknown>>;
}

const schemaExtensions = new Map<string, SchemaExtension>();
const workAdapters = new Map<string, WorkAdapterTraits>();
const SINGLE_OWNER = [
  ['githubTables', 'GitHub tables'],
  ['toolDefaults', 'tool defaults'],
  ['messageTasks', 'message tasks'],
] as const;

export function registerSchemaExtension(extension: SchemaExtension): void {
  for (const [key, label] of SINGLE_OWNER) {
    const owner = [...schemaExtensions.values()].find((other) => other[key]);
    if (extension[key] && owner && owner.id !== extension.id) {
      throw new Error(`Extension "${owner.id}" already registered the ${label}`);
    }
  }
  schemaExtensions.set(extension.id, extension);
}

export function hasSchemaExtension(id: string): boolean {
  return schemaExtensions.has(id);
}

export function workAdapterTraits(adapter: string): WorkAdapterTraits {
  return workAdapters.get(adapter) ?? {};
}

export function registerWorkAdapter(id: string, traits: WorkAdapterTraits): void {
  workAdapters.set(id, traits);
}

export function callerRoleAccess(role: string): readonly CallerAccess[] {
  return [...schemaExtensions.values()].flatMap((extension) => extension.callerRoles?.[role] ?? []);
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

export function extensionGitHubTables(): ExtensionGitHubTables[] {
  return [...schemaExtensions.values()].flatMap((extension) => extension.githubTables ?? []);
}

export function extensionToolDefaults(): ExtensionToolDefaults | undefined {
  return [...schemaExtensions.values()].find((extension) => extension.toolDefaults)?.toolDefaults;
}

export function extensionMessageTaskTable(db: BunDatabase): string | undefined {
  const table = [...schemaExtensions.values()].find((extension) => extension.messageTasks)
    ?.messageTasks?.table;
  return table && schemaTableExists(db, table) ? table : undefined;
}

export function extensionInventorySources(): ExtensionInventorySource[] {
  return [...schemaExtensions.values()].flatMap((extension) => extension.inventory ?? []);
}

export function extensionSessionCondition(
  db: BunDatabase,
  key: 'ownedSessions' | 'endedTaskSessions'
): string {
  const parts = [...schemaExtensions.values()].flatMap((extension) => {
    const condition = extension[key];
    return condition && schemaTableExists(db, condition.table) ? [`(${condition.where})`] : [];
  });
  return parts.length ? `(${parts.join(' OR ')})` : '0';
}

export function extensionOwnsWorkspace(db: BunDatabase, spaceId: string, path: string): boolean {
  return [...schemaExtensions.values()].every(
    (extension) => extension.ownsWorkspace?.(db, spaceId, path) ?? true
  );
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
