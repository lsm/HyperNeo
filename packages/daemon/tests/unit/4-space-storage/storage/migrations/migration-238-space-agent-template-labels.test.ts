import { describe, expect, test } from 'bun:test';
import { createSpaceAgentTemplatesTable } from '../../../../../../space/src/storage/schema/space-agent-templates.ts';
import {
  addSpaceAgentTemplateVersion,
  createSpaceAgentTemplateVersionSeq,
} from '../../../helpers/space-agent-template-tables.ts';
import { runMigrations } from '../../../../../src/storage/schema/migrations.ts';
import { runMigration238 } from '../../../../../src/storage/schema/m238-space-agent-template-labels.ts';
import { runMigration243 } from '../../../../../../space/src/storage/schema/m243-space-agent-template-space-key.ts';
import { runMigration246 } from '../../../../../../space/src/storage/schema/m246-template-version-seq-space-key.ts';
import { SpaceAgentTemplateRepository } from '../../../../../../space/src/storage/space-agent-template-repository.ts';
import { Database as BunDatabase } from '../../../../../src/storage/sqlite-compat';

interface ColumnRow {
  name: string;
}

function columnNames(db: BunDatabase, tableName: string): string[] {
  return db
    .prepare(`PRAGMA table_info(${JSON.stringify(tableName)})`)
    .all()
    .map((row) => (row as ColumnRow).name);
}

describe('migration 238: space_agent_templates labels column', () => {
  test('adds the labels column to a pre-existing table and reads it back as empty', () => {
    const db = new BunDatabase(':memory:');
    createSpaceAgentTemplatesTable(db);
    addSpaceAgentTemplateVersion(db);
    createSpaceAgentTemplateVersionSeq(db);

    expect(columnNames(db, 'space_agent_templates')).not.toContain('labels');

    db.prepare(
      `INSERT INTO space_agent_templates (key, handle, display_name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`
    ).run('pre.custom', 'pre', 'Pre', 1000, 1000);

    runMigration238(db);

    expect(columnNames(db, 'space_agent_templates')).toContain('labels');

    runMigration243(db);
    runMigration246(db);
    const repo = new SpaceAgentTemplateRepository(db);
    expect(repo.getOwned('', 'pre.custom')?.labels).toEqual([]);
    const created = repo.createOwned('', {
      key: 'post.custom',
      handle: 'post',
      labels: ['quality'],
    });
    expect(created.labels).toEqual(['quality']);
    expect(repo.getOwned('', 'post.custom')?.labels).toEqual(['quality']);
    db.close();
  });

  test('is idempotent when run twice', () => {
    const db = new BunDatabase(':memory:');
    createSpaceAgentTemplatesTable(db);
    addSpaceAgentTemplateVersion(db);
    createSpaceAgentTemplateVersionSeq(db);
    runMigration238(db);
    runMigration238(db);

    runMigration243(db);
    runMigration246(db);
    const repo = new SpaceAgentTemplateRepository(db);
    repo.createOwned('', { key: 'idempotent.custom', handle: 'idempotent' });

    expect(repo.getOwned('', 'idempotent.custom')?.labels).toEqual([]);
    db.close();
  });

  test('runs as part of the registered migration sequence', () => {
    const db = new BunDatabase(':memory:');
    runMigrations(db, () => {});

    runMigration243(db);
    runMigration246(db);
    const repo = new SpaceAgentTemplateRepository(db);
    const created = repo.createOwned('', { key: 'registered.custom', handle: 'registered' });

    expect(created.labels).toEqual([]);
    const updated = repo.casUpdateOwned('', 'registered.custom', { labels: ['release'] });
    expect(updated?.labels).toEqual(['release']);
    db.close();
  });
});
