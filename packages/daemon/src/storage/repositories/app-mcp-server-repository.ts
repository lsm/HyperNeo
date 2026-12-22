import { defineDbOp } from '../db-gateway/db-op.ts';
import type { Database as BunDatabase } from '../sqlite-compat.ts';
import { generateUUID } from '@hyperneo/shared';
import type {
  AppMcpServer,
  AppMcpServerAuth,
  AppMcpServerSource,
  AppMcpServerSourceType,
  CreateAppMcpServerRequest,
  UpdateAppMcpServerRequest,
} from '@hyperneo/shared';
import type { ReactiveDatabase } from '../reactive-database.ts';
import { flag, omittable, omittableJson, rowTable, text } from './row-table.ts';

const VALID_SOURCE_TYPES = new Set<AppMcpServerSourceType>(['stdio', 'sse', 'http']);
const VALID_SOURCES = new Set<AppMcpServerSource>(['builtin', 'user', 'imported']);

const ORDER = 'ORDER BY created_at IS NULL, created_at ASC';
const EDITABLE = {
  name: 'ifDefined',
  description: 'ifPresent',
  sourceType: 'ifDefined',
  command: 'ifPresent',
  args: 'ifPresent',
  env: 'ifPresent',
  url: 'ifPresent',
  headers: 'ifPresent',
  enabled: 'ifDefined',
  source: 'ifDefined',
  sourcePath: 'ifPresent',
} as const;

const serverTable = (db: BunDatabase) =>
  rowTable<AppMcpServer>(db, 'app_mcp_servers', {
    id: text,
    name: text,
    description: omittable,
    sourceType: text,
    command: omittable,
    args: omittableJson,
    env: omittableJson,
    url: omittable,
    headers: omittableJson,
    enabled: flag,
    source: { ...text, read: (stored) => stored ?? 'user' },
    sourcePath: omittable,
    lastAttachError: omittable,
    createdAt: omittable,
    updatedAt: omittable,
    auth: omittableJson,
  });

export interface McpAttachOutcome {
  name: string;
  error: string | null;
}

function validateSourceType(sourceType: string): void {
  if (!VALID_SOURCE_TYPES.has(sourceType as AppMcpServerSourceType)) {
    throw new Error(
      `Invalid sourceType "${sourceType}". Must be one of: ${[...VALID_SOURCE_TYPES].join(', ')}`
    );
  }
}

export function retargetsOAuth(
  row: AppMcpServer,
  updates: { url?: string | null; sourceType?: string; auth?: null }
): boolean {
  return (
    'auth' in updates ||
    ('url' in updates && (updates.url ?? undefined) !== row.url) ||
    (updates.sourceType !== undefined && updates.sourceType !== row.sourceType)
  );
}

function validateSource(source: string): void {
  if (!VALID_SOURCES.has(source as AppMcpServerSource)) {
    throw new Error(`Invalid source "${source}". Must be one of: ${[...VALID_SOURCES].join(', ')}`);
  }
}

export class AppMcpServerRepository {
  private readonly servers: ReturnType<typeof serverTable>;

  constructor(
    private db: BunDatabase,
    private reactiveDb: Pick<ReactiveDatabase, 'notifyChange'>
  ) {
    this.servers = serverTable(db);
  }

  isNameTaken(name: string, excludeId?: string): boolean {
    return this.servers.taken('name', name, excludeId);
  }

  create(req: CreateAppMcpServerRequest): AppMcpServer {
    if ('auth' in req) throw new Error('OAuth is set by connecting a server, not by create');
    validateSourceType(req.sourceType);

    const source: AppMcpServerSource = req.source ?? 'user';
    validateSource(source);

    if (this.isNameTaken(req.name)) {
      throw new Error(`An MCP server named "${req.name}" already exists`);
    }

    const id = generateUUID();
    const now = Date.now();

    this.servers.insert({
      id,
      name: req.name,
      description: req.description,
      sourceType: req.sourceType,
      command: req.command,
      args: req.args,
      env: req.env,
      url: req.url,
      headers: req.headers,
      enabled: req.enabled ?? true,
      source,
      sourcePath: req.sourcePath,
      createdAt: now,
      updatedAt: now,
    });

    this.reactiveDb.notifyChange('app_mcp_servers');
    return this.get(id)!;
  }

  listBySourcePath(sourcePath: string): AppMcpServer[] {
    return this.servers.list(`WHERE source_path = ? AND source = 'imported'`, sourcePath);
  }

  listImported(): AppMcpServer[] {
    return this.servers.list(`WHERE source = 'imported'`);
  }

  getImportedByPathAndName(sourcePath: string, name: string): AppMcpServer | null {
    return this.servers.find(
      `source = 'imported' AND source_path = ? AND name = ?`,
      sourcePath,
      name
    );
  }

  get(id: string): AppMcpServer | null {
    return this.servers.find('id = ?', id);
  }

  getByName(name: string): AppMcpServer | null {
    return this.servers.find('name = ?', name);
  }

  list(): AppMcpServer[] {
    return this.servers.list(ORDER);
  }

  listEnabled(): AppMcpServer[] {
    return this.servers.list(`WHERE enabled = 1 ${ORDER}`);
  }

  validateUpdate(id: string, updates: Omit<UpdateAppMcpServerRequest, 'id'>): void {
    if ('auth' in updates) throw new Error('OAuth is set by connecting a server, not by update');

    if (updates.name !== undefined && this.isNameTaken(updates.name, id)) {
      throw new Error(`An MCP server named "${updates.name}" already exists`);
    }

    if (updates.sourceType !== undefined) {
      validateSourceType(updates.sourceType);
    }

    if (updates.source !== undefined) {
      validateSource(updates.source);
    }
  }

  update(id: string, updates: Omit<UpdateAppMcpServerRequest, 'id'>): AppMcpServer | null {
    if (!this.get(id)) return null;
    return this.writeUpdate(id, updates, false);
  }

  replaceOAuthUrl(id: string, updates: Omit<UpdateAppMcpServerRequest, 'id'>, clearAuth: boolean) {
    return this.writeUpdate(id, updates, true, clearAuth);
  }

  private writeUpdate(
    id: string,
    updates: Omit<UpdateAppMcpServerRequest, 'id'>,
    replaceOAuthUrl: boolean,
    clearAuth = false
  ): AppMcpServer | null {
    this.validateUpdate(id, updates);

    const { sets, values } = this.servers.changes(updates, EDITABLE);
    if (clearAuth) sets.push('auth = NULL');

    if (sets.length > 0) {
      sets.push('last_attach_error = NULL', 'updated_at = ?');
      values.push(Date.now());
      const urlProvided = 'url' in updates;
      const statement = `UPDATE app_mcp_servers SET ${sets.join(', ')} WHERE id = ? AND`;
      const result = replaceOAuthUrl
        ? this.db
            .prepare(`${statement} source_type = 'http' AND json_extract(auth, '$.active') = 0`)
            .run(...values, id)
        : this.db
            .prepare(
              `${statement} (auth IS NULL OR ((? = 0 OR url IS ?) AND source_type = COALESCE(?, source_type)))`
            )
            .run(
              ...values,
              id,
              Number(urlProvided),
              updates.url ?? null,
              updates.sourceType ?? null
            );
      if (result.changes === 0) {
        const current = this.get(id);
        if (current?.auth) {
          throw new Error(`MCP server "${current.name}" uses OAuth; disconnect it first`);
        }
        return null;
      }
      this.reactiveDb.notifyChange('app_mcp_servers');
    }

    return this.get(id);
  }

  recordAttachOutcomes(outcomes: readonly McpAttachOutcome[]): void {
    if (outcomes.length === 0) return;

    const statement = this.db.prepare(
      `UPDATE app_mcp_servers SET last_attach_error = ? WHERE name = ? AND last_attach_error IS NOT ?`
    );

    let changed = false;
    for (const outcome of outcomes) {
      const result = statement.run(outcome.error, outcome.name, outcome.error);
      if (result.changes > 0) changed = true;
    }

    if (changed) {
      this.reactiveDb.notifyChange('app_mcp_servers');
    }
  }

  setAuth(id: string, auth: AppMcpServerAuth | null): AppMcpServer | null {
    const result = this.db
      .prepare(
        `UPDATE app_mcp_servers SET auth = ?1, updated_at = ?2
         WHERE id = ?3 AND (?1 IS NULL OR source_type = 'http')`
      )
      .run(auth ? JSON.stringify(auth) : null, Date.now(), id);
    if (result.changes === 0) {
      const current = this.get(id);
      if (current) throw new Error(`OAuth needs an http MCP server, not ${current.sourceType}`);
      return null;
    }
    this.reactiveDb.notifyChange('app_mcp_servers');
    return this.get(id);
  }

  deleteOAuth(id: string): boolean {
    return this.remove(`DELETE FROM app_mcp_servers WHERE id = ? AND auth IS NOT NULL`, id);
  }

  delete(id: string): boolean {
    return this.remove(`DELETE FROM app_mcp_servers WHERE id = ? AND auth IS NULL`, id);
  }

  private remove(sql: string, id: string): boolean {
    const result = this.db.prepare(sql).run(id);
    const deleted = result.changes > 0;
    if (deleted) {
      this.reactiveDb.notifyChange('app_mcp_servers');
    }
    return deleted;
  }
}

export const appMcpRegistryRead = defineDbOp<void, AppMcpServer[]>({
  name: 'mcp.registry.list',
  mode: 'read',
  run: (db, _input, changes) => new AppMcpServerRepository(db, changes).list(),
});
