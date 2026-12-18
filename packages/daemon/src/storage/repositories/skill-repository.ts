import type { AppSkill, SkillValidationStatus, UpdateSkillParams } from '@hyperneo/shared';
import type { ReactiveDatabase } from '../reactive-database.ts';
import type { Database as BunDatabase } from '../sqlite-compat.ts';
import { flag, json, rowTable, text } from './row-table.ts';

const EDITABLE = {
  displayName: 'ifDefined',
  description: 'ifDefined',
  enabled: 'ifDefined',
  config: 'ifDefined',
} as const;

const skillTable = (db: BunDatabase) =>
  rowTable<AppSkill>(db, 'skills', {
    id: text,
    name: text,
    displayName: text,
    description: text,
    sourceType: text,
    config: json,
    enabled: flag,
    builtIn: flag,
    validationStatus: text,
    createdAt: text,
  });

export class SkillRepository {
  private readonly skills: ReturnType<typeof skillTable>;

  constructor(
    private db: BunDatabase,
    private reactiveDb: ReactiveDatabase
  ) {
    this.skills = skillTable(db);
  }

  findAll(): AppSkill[] {
    return this.skills.list('ORDER BY created_at ASC');
  }

  get(id: string): AppSkill | null {
    return this.skills.find('id = ?', id);
  }

  getByName(name: string): AppSkill | null {
    return this.skills.find('name = ?', name);
  }

  findEnabled(): AppSkill[] {
    return this.skills.list('WHERE enabled = 1 ORDER BY created_at ASC');
  }

  insert(skill: AppSkill): void {
    this.skills.insert(skill);
    this.reactiveDb.notifyChange('skills');
  }

  update(id: string, fields: UpdateSkillParams): void {
    const { sets, values } = this.skills.changes(fields, EDITABLE);
    if (!sets.length) return;
    this.db.prepare(`UPDATE skills SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
    this.reactiveDb.notifyChange('skills');
  }

  setEnabled(id: string, enabled: boolean): void {
    this.db.prepare(`UPDATE skills SET enabled = ? WHERE id = ?`).run(enabled ? 1 : 0, id);
    this.reactiveDb.notifyChange('skills');
  }

  setValidationStatus(id: string, status: SkillValidationStatus): boolean {
    const result = this.db
      .prepare(`UPDATE skills SET validation_status = ? WHERE id = ?`)
      .run(status, id);
    const changed = result.changes > 0;
    if (changed) {
      this.reactiveDb.notifyChange('skills');
    }
    return changed;
  }

  delete(id: string): boolean {
    const result = this.db.prepare(`DELETE FROM skills WHERE id = ?`).run(id);
    const deleted = result.changes > 0;
    if (deleted) {
      this.reactiveDb.notifyChange('skills');
    }
    return deleted;
  }
}
