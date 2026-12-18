import type { CreateProviderParams, ProviderRecord, UpdateProviderParams } from '@hyperneo/shared';
import { generateUUID } from '@hyperneo/shared';
import type { ReactiveDatabase } from '../reactive-database.ts';
import type { Database as BunDatabase } from '../sqlite-compat.ts';
import { flag, optional, rowTable, text } from './row-table.ts';

const ORDER = 'ORDER BY sort_order ASC, created_at ASC';
const EDITABLE = {
  displayName: 'ifDefined',
  authType: 'ifDefined',
  isEnabled: 'ifDefined',
  isDefault: 'ifDefined',
  sortOrder: 'ifDefined',
  baseUrl: 'ifPresent',
  configJson: 'ifPresent',
  customEndpointConfigJson: 'ifPresent',
  healthStatus: 'ifDefined',
  lastHealthCheckAt: 'ifDefined',
  needsLoginAt: 'ifPresent',
} as const;

const providerTable = (db: BunDatabase) =>
  rowTable<ProviderRecord>(db, 'providers', {
    id: text,
    providerId: text,
    displayName: text,
    kind: text,
    authType: text,
    isEnabled: flag,
    isDefault: flag,
    sortOrder: text,
    baseUrl: optional,
    configJson: optional,
    customEndpointConfigJson: optional,
    healthStatus: text,
    lastHealthCheckAt: optional,
    needsLoginAt: optional,
    createdAt: text,
    updatedAt: text,
  });

function requireOneOf(label: string, valid: readonly string[], value: string): void {
  if (!valid.includes(value))
    throw new Error(`Invalid ${label} "${value}". Must be one of: ${valid.join(', ')}`);
}
const validateAuthType = (value: string) =>
  requireOneOf('authType', ['api_key', 'oauth', 'none'], value);

export class ProviderRepository {
  private readonly providers: ReturnType<typeof providerTable>;

  constructor(
    private db: BunDatabase,
    private reactiveDb: ReactiveDatabase
  ) {
    this.providers = providerTable(db);
  }

  getDatabase(): BunDatabase {
    return this.db;
  }

  listProviders(): ProviderRecord[] {
    return this.providers.list(ORDER);
  }

  listEnabledProviders(): ProviderRecord[] {
    return this.providers.list(`WHERE is_enabled = 1 ${ORDER}`);
  }

  getProvider(id: string): ProviderRecord | null {
    return this.providers.find('id = ?', id);
  }

  getProviderByProviderId(providerId: string): ProviderRecord | null {
    return this.providers.find('provider_id = ?', providerId);
  }

  setNeedsLogin(providerId: string, at: number | null): void {
    const existing = this.getProviderByProviderId(providerId) ?? this.getProvider(providerId);
    if (!existing) return;
    this.updateProvider(existing.id, { needsLoginAt: at });
  }

  getNeedsLoginAt(providerId: string): number | null {
    return this.getProviderByProviderId(providerId)?.needsLoginAt ?? null;
  }

  isProviderIdTaken(providerId: string, excludeId?: string): boolean {
    return this.providers.taken('provider_id', providerId, excludeId);
  }

  createProvider(params: CreateProviderParams): ProviderRecord {
    requireOneOf('kind', ['built_in', 'custom_endpoint'], params.kind);
    validateAuthType(params.authType);
    if (this.isProviderIdTaken(params.providerId))
      throw new Error(`Provider "${params.providerId}" already exists`);
    const id = generateUUID();
    const now = Date.now();
    this.providers.insert({
      id,
      providerId: params.providerId,
      displayName: params.displayName,
      kind: params.kind,
      authType: params.authType,
      isEnabled: params.isEnabled ?? true,
      isDefault: params.isDefault ?? false,
      sortOrder: params.sortOrder ?? 0,
      baseUrl: params.baseUrl,
      configJson: params.configJson,
      customEndpointConfigJson: params.customEndpointConfigJson,
      healthStatus: 'unknown',
      createdAt: now,
      updatedAt: now,
    });
    return this.written(id);
  }

  updateProvider(id: string, params: UpdateProviderParams): ProviderRecord | null {
    if (!this.getProvider(id)) return null;
    if (params.authType !== undefined) validateAuthType(params.authType);
    const { sets, values } = this.providers.changes(params, EDITABLE);
    if (sets.length)
      this.db
        .prepare(`UPDATE providers SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`)
        .run(...values, Date.now(), id);
    return this.written(id);
  }

  private written(id: string): ProviderRecord {
    this.reactiveDb.notifyChange('providers');
    const result = this.getProvider(id);
    if (!result) throw new Error(`Failed to read provider ${id} after write`);
    return result;
  }

  deleteProvider(id: string): boolean {
    const result = this.db.prepare(`DELETE FROM providers WHERE id = ?`).run(id);
    const deleted = result.changes > 0;
    if (deleted) {
      this.reactiveDb.notifyChange('providers');
    }
    return deleted;
  }

  setDefaultProvider(id: string): void {
    const existing = this.getProvider(id);
    if (!existing) throw new Error(`Provider ${id} not found`);

    const tx = this.db.transaction(() => {
      this.db.prepare(`UPDATE providers SET is_default = 0`).run();
      this.db.prepare(`UPDATE providers SET is_default = 1 WHERE id = ?`).run(id);
    });
    tx();

    this.reactiveDb.notifyChange('providers');
  }

  hasCompletedStartupImport(name: 'legacy-providers' | 'deepseek-provider'): boolean {
    return Boolean(
      this.db
        .prepare('SELECT 1 FROM migration_markers WHERE key = ?')
        .get(`provider-import:${name}`)
    );
  }

  completeStartupImport(name: 'legacy-providers' | 'deepseek-provider'): void {
    this.db
      .prepare('INSERT OR IGNORE INTO migration_markers (key, applied_at) VALUES (?, ?)')
      .run(`provider-import:${name}`, Date.now());
  }

  countProviders(): number {
    const row = this.db.prepare(`SELECT COUNT(*) as count FROM providers`).get() as {
      count: number;
    };
    return row.count;
  }
}
