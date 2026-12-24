import { canonicalThinkingFields } from '../../../daemon/src/lib/thinking-level-write.ts';
import type {
  CreateSpaceAgentTemplateParams,
  SettingSource,
  SpaceAgentAutonomyLevel,
  SpaceAgentTemplate,
  Thinking,
  UpdateSpaceAgentTemplateParams,
  AgentModelPoolEntry,
} from '@hyperneo/shared';
import type { Database as BunDatabase } from '../../../daemon/src/storage/sqlite-compat.ts';
import type { SQLiteValue } from '../../../daemon/src/storage/types.ts';

export type SpaceAgentTemplateRecord = SpaceAgentTemplate & { version: number };

export class SpaceAgentTemplateRepository {
  constructor(private db: BunDatabase) {}

  createOwned(spaceId: string, params: CreateSpaceAgentTemplateParams): SpaceAgentTemplate {
    params = canonicalThinkingFields(params);
    const now = Date.now();
    const version = this.nextVersionFor(spaceId, params.key);
    this.db
      .prepare(
        `INSERT INTO space_agent_templates (
						space_id, key, handle, display_name, description, instructions,
						suggested_autonomy_level, model, provider, model_pool, thinking_level,
						setting_sources, tools, labels, created_at, updated_at, version
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        spaceId,
        params.key,
        params.handle,
        params.displayName ?? params.handle,
        params.description ?? '',
        params.instructions ?? '',
        params.suggestedAutonomyLevel ?? 2,
        params.model ?? null,
        params.provider ?? null,
        encodeJsonArray(params.modelPool),
        params.thinkingLevel ?? null,
        params.settingSources === undefined ? null : JSON.stringify(params.settingSources),
        encodeJsonArray(params.tools),
        encodeJsonArray(params.labels),
        now,
        now,
        version
      );
    return this.getOwned(spaceId, params.key) as SpaceAgentTemplate;
  }

  getOwned(spaceId: string, key: string): SpaceAgentTemplate | null {
    const row = this.ownedRow(spaceId, key);
    return row ? rowToTemplate(row) : null;
  }

  getOwnedWithVersion(spaceId: string, key: string): SpaceAgentTemplateRecord | null {
    const row = this.ownedRow(spaceId, key);
    return row ? rowToTemplateRecord(row) : null;
  }

  listOwned(spaceId: string): SpaceAgentTemplate[] {
    return this.ownedRows(spaceId).map(rowToTemplate);
  }

  listOwnedWithVersions(spaceId: string): SpaceAgentTemplateRecord[] {
    return this.ownedRows(spaceId).map(rowToTemplateRecord);
  }

  casUpdateOwned(
    spaceId: string,
    key: string,
    params: UpdateSpaceAgentTemplateParams,
    expectedVersion?: number
  ): SpaceAgentTemplate | null {
    const { fields, values } = updateAssignments(params);
    if (fields.length === 0) {
      if (expectedVersion === undefined) return this.getOwned(spaceId, key);
      const current = this.getOwnedWithVersion(spaceId, key);
      return current !== null && current.version === expectedVersion
        ? this.getOwned(spaceId, key)
        : null;
    }
    const owner = this.effectiveOwner(spaceId, key);
    if (owner === null) return null;
    fields.push('updated_at = ?');
    fields.push('version = ?');
    values.push(Date.now());
    values.push(this.nextVersionFor(owner, key));
    values.push(owner);
    values.push(key);
    let where = `WHERE space_id = ? AND key = ?`;
    if (expectedVersion !== undefined) {
      where += ' AND version = ?';
      values.push(expectedVersion);
    }
    const result = this.db
      .prepare(`UPDATE space_agent_templates SET ${fields.join(', ')} ${where}`)
      .run(...values);
    if (result.changes === 0) return null;
    return this.getOwned(spaceId, key);
  }

  deleteOwned(spaceId: string, key: string, expectedVersion?: number): boolean {
    const owner = this.effectiveOwner(spaceId, key);
    if (owner === null) return false;
    const params: SQLiteValue[] = [owner, key];
    let sql = `DELETE FROM space_agent_templates WHERE space_id = ? AND key = ?`;
    if (expectedVersion !== undefined) {
      sql += ' AND version = ?';
      params.push(expectedVersion);
    }
    return this.db.prepare(sql).run(...params).changes > 0;
  }

  hideBuiltInKey(spaceId: string, key: string): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO space_agent_template_hides (space_id, key, created_at)
         VALUES (?, ?, ?)`
      )
      .run(spaceId, key, Date.now());
  }

  unhideBuiltInKey(spaceId: string, key: string): void {
    this.db
      .prepare(`DELETE FROM space_agent_template_hides WHERE space_id = ? AND key = ?`)
      .run(spaceId, key);
  }

  hiddenBuiltInKeys(spaceId: string): ReadonlySet<string> {
    const rows = this.db
      .prepare(`SELECT key FROM space_agent_template_hides WHERE space_id = ?`)
      .all(spaceId) as Array<{ key: string }>;
    return new Set(rows.map((row) => row.key));
  }

  private effectiveOwner(spaceId: string, key: string): string | null {
    const row = this.db
      .prepare(`SELECT space_id FROM space_agent_templates WHERE space_id = ? AND key = ?`)
      .get(spaceId, key) as { space_id: string } | undefined;
    return row ? row.space_id : null;
  }

  private ownedRow(spaceId: string, key: string): Record<string, unknown> | undefined {
    return this.db
      .prepare(`SELECT * FROM space_agent_templates WHERE space_id = ? AND key = ?`)
      .get(spaceId, key) as Record<string, unknown> | undefined;
  }

  private ownedRows(spaceId: string): Record<string, unknown>[] {
    return this.db
      .prepare(
        `SELECT * FROM space_agent_templates
          WHERE space_id = ?
          ORDER BY created_at ASC, key ASC`
      )
      .all(spaceId) as Record<string, unknown>[];
  }

  private nextVersionFor(spaceId: string, key: string): number {
    const row = this.db
      .prepare(
        `INSERT INTO space_agent_template_version_seq (space_id, key, next_version)
					 VALUES (
						 ?1,
						 ?2,
						 COALESCE(
							 (SELECT MAX(next_version) FROM space_agent_template_version_seq WHERE key = ?2),
							 0
						 ) + 1
					 )
					 ON CONFLICT(space_id, key) DO UPDATE SET next_version =
						 COALESCE(
							 (SELECT MAX(seq.next_version) FROM space_agent_template_version_seq seq
								 WHERE seq.key = ?2),
							 0
						 ) + 1
					 RETURNING next_version`
      )
      .get(spaceId, key) as { next_version: number } | undefined;
    return row?.next_version ?? 1;
  }
}

function rowToTemplate(row: Record<string, unknown>): SpaceAgentTemplate {
  return {
    key: row.key as string,
    handle: row.handle as string,
    displayName: row.display_name as string,
    description: (row.description as string | null) ?? '',
    instructions: (row.instructions as string | null) ?? '',
    suggestedAutonomyLevel: row.suggested_autonomy_level as SpaceAgentAutonomyLevel,
    model: (row.model as string | null) ?? null,
    provider: (row.provider as string | null) ?? null,
    modelPool: decodeJsonArray<AgentModelPoolEntry>(row.model_pool),
    thinkingLevel: (row.thinking_level as Thinking | null) ?? null,
    settingSources: decodeJsonArray<SettingSource>(row.setting_sources),
    tools: decodeJsonArray<string>(row.tools),
    labels: decodeJsonArray<string>(row.labels) ?? [],
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
    version: (row.version as number | undefined) ?? 1,
  };
}

function rowToTemplateRecord(row: Record<string, unknown>): SpaceAgentTemplateRecord {
  return {
    ...rowToTemplate(row),
    version: (row.version as number | undefined) ?? 1,
  };
}

function encodeJsonArray<T>(value: T[] | null | undefined): string | null {
  return value != null && value.length > 0 ? JSON.stringify(value) : null;
}

function decodeJsonArray<T>(value: unknown): T[] | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  return JSON.parse(value) as T[];
}

function updateAssignments(params: UpdateSpaceAgentTemplateParams): {
  fields: string[];
  values: SQLiteValue[];
} {
  params = canonicalThinkingFields(params);
  const fields: string[] = [];
  const values: SQLiteValue[] = [];

  if (params.handle !== undefined) {
    fields.push('handle = ?');
    values.push(params.handle);
  }
  if (params.displayName !== undefined) {
    fields.push('display_name = ?');
    values.push(params.displayName);
  }
  if (params.description !== undefined) {
    fields.push('description = ?');
    values.push(params.description);
  }
  if (params.instructions !== undefined) {
    fields.push('instructions = ?');
    values.push(params.instructions);
  }
  if (params.suggestedAutonomyLevel !== undefined) {
    fields.push('suggested_autonomy_level = ?');
    values.push(params.suggestedAutonomyLevel);
  }
  if (params.model !== undefined) {
    fields.push('model = ?');
    values.push(params.model ?? null);
  }
  if (params.provider !== undefined) {
    fields.push('provider = ?');
    values.push(params.provider ?? null);
  }
  if (params.modelPool !== undefined) {
    fields.push('model_pool = ?');
    values.push(encodeJsonArray(params.modelPool));
  }
  if (params.thinkingLevel !== undefined) {
    fields.push('thinking_level = ?');
    values.push(params.thinkingLevel ?? null);
  }
  if (params.settingSources !== undefined) {
    fields.push('setting_sources = ?');
    values.push(params.settingSources === null ? null : JSON.stringify(params.settingSources));
  }
  if (params.tools !== undefined) {
    fields.push('tools = ?');
    values.push(encodeJsonArray(params.tools));
  }
  if (params.labels !== undefined) {
    fields.push('labels = ?');
    values.push(encodeJsonArray(params.labels));
  }

  return { fields, values };
}
