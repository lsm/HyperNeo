import { describe, test, expect, beforeEach } from 'bun:test';
import { Database } from '../../../../src/storage/sqlite-compat';
import { SpaceRepository } from '../../../../../space/src/storage/space-repository';
import { slugify } from '../../../../../space/src/agents/slug';

function createTestDb(): InstanceType<typeof Database> {
  const db = new Database(':memory:');
  db.exec(`
		CREATE TABLE spaces (
			id TEXT PRIMARY KEY,
			workspace_path TEXT NOT NULL UNIQUE,
			name TEXT NOT NULL,
			description TEXT NOT NULL DEFAULT '',
			background_context TEXT NOT NULL DEFAULT '',
			instructions TEXT NOT NULL DEFAULT '',
			default_model TEXT,
			allowed_models TEXT NOT NULL DEFAULT '[]',
			session_ids TEXT NOT NULL DEFAULT '[]',
			status TEXT NOT NULL DEFAULT 'active'
				CHECK(status IN ('active', 'archived')),
			autonomy_level TEXT DEFAULT 'supervised',
			max_concurrent_tasks INTEGER NOT NULL DEFAULT 1,
			config TEXT,
			task_agent_config TEXT,
			setting_sources TEXT DEFAULT NULL,
			slug TEXT,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		)
	`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_spaces_slug ON spaces(slug)`);
  return db;
}

describe('SpaceRepository — slug operations', () => {
  let db: InstanceType<typeof Database>;
  let repo: SpaceRepository;

  beforeEach(() => {
    db = createTestDb();
    repo = new SpaceRepository(db);
  });

  test('createSpace stores slug', () => {
    const space = repo.createSpace({
      workspacePath: '/tmp/test-ws',
      name: 'My Project',
      slug: 'my-project',
    });

    expect(space.slug).toBe('my-project');
  });

  test('getSpace returns slug', () => {
    const created = repo.createSpace({
      workspacePath: '/tmp/test-ws',
      name: 'My Project',
      slug: 'my-project',
    });

    const fetched = repo.getSpace(created.id);
    expect(fetched).not.toBeNull();
    expect(fetched!.slug).toBe('my-project');
  });

  test('getSpaceBySlug finds space by slug', () => {
    repo.createSpace({
      workspacePath: '/tmp/test-ws',
      name: 'My Project',
      slug: 'my-project',
    });

    const found = repo.getSpaceBySlug('my-project');
    expect(found).not.toBeNull();
    expect(found!.name).toBe('My Project');
  });

  test('getSpaceBySlug returns null for unknown slug', () => {
    expect(repo.getSpaceBySlug('nonexistent')).toBeNull();
  });

  test('updateSlug changes the slug', () => {
    const space = repo.createSpace({
      workspacePath: '/tmp/test-ws',
      name: 'My Project',
      slug: 'my-project',
    });

    const updated = repo.updateSlug(space.id, 'new-slug');
    expect(updated).not.toBeNull();
    expect(updated!.slug).toBe('new-slug');
  });

  test('updateSlug enforces uniqueness', () => {
    repo.createSpace({
      workspacePath: '/tmp/ws-1',
      name: 'Space One',
      slug: 'space-one',
    });
    const space2 = repo.createSpace({
      workspacePath: '/tmp/ws-2',
      name: 'Space Two',
      slug: 'space-two',
    });

    expect(() => repo.updateSlug(space2.id, 'space-one')).toThrow();
  });

  test('getAllSlugs returns all slugs', () => {
    repo.createSpace({
      workspacePath: '/tmp/ws-1',
      name: 'Space One',
      slug: 'space-one',
    });
    repo.createSpace({
      workspacePath: '/tmp/ws-2',
      name: 'Space Two',
      slug: 'space-two',
    });

    const slugs = repo.getAllSlugs();
    expect(slugs).toContain('space-one');
    expect(slugs).toContain('space-two');
    expect(slugs).toHaveLength(2);
  });

  test('listSpaces includes slug in results', () => {
    repo.createSpace({
      workspacePath: '/tmp/ws-1',
      name: 'First',
      slug: 'first',
    });
    repo.createSpace({
      workspacePath: '/tmp/ws-2',
      name: 'Second',
      slug: 'second',
    });

    const spaces = repo.listSpaces();
    expect(spaces).toHaveLength(2);
    expect(spaces.every((s) => s.slug.length > 0)).toBe(true);
  });
});

describe('slugify — collision handling with repository', () => {
  test('generates unique slugs for spaces with same name', () => {
    const existing = ['my-project'];
    const slug1 = slugify('My Project', existing);
    expect(slug1).toBe('my-project-2');

    existing.push(slug1);
    const slug2 = slugify('My Project', existing);
    expect(slug2).toBe('my-project-3');
  });

  test('generates unique slug when existing list is empty', () => {
    expect(slugify('My Project', [])).toBe('my-project');
  });
});
