import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { createReactiveDatabase } from '../../../src/storage/reactive-database';
import { ProviderRepository } from '../../../src/storage/repositories/provider-repository';
import { createTables } from '../../../src/storage/schema/index';
import { Database } from '../../../src/storage/sqlite-compat';

describe('ProviderRepository', () => {
  let db: Database;
  let reactiveDb: ReturnType<typeof createReactiveDatabase>;
  let repo: ProviderRepository;

  beforeEach(() => {
    db = new Database(':memory:');
    createTables(db);
    reactiveDb = createReactiveDatabase({
      getDatabase: () => db,
    } as unknown as import('../../../src/storage/database').Database);
    repo = new ProviderRepository(db, reactiveDb);
  });

  afterEach(() => {
    db.close();
  });

  it('creates a provider', () => {
    const record = repo.createProvider({
      providerId: 'anthropic',
      displayName: 'Anthropic',
      kind: 'built_in',
      authType: 'api_key',
    });

    expect(record.providerId).toBe('anthropic');
    expect(record.displayName).toBe('Anthropic');
    expect(record.isEnabled).toBe(true);
    expect(record.isDefault).toBe(false);
    expect(record.healthStatus).toBe('unknown');
  });

  it('lists providers ordered by sort_order', () => {
    repo.createProvider({
      providerId: 'b',
      displayName: 'B',
      kind: 'built_in',
      authType: 'none',
      sortOrder: 2,
    });
    repo.createProvider({
      providerId: 'a',
      displayName: 'A',
      kind: 'built_in',
      authType: 'none',
      sortOrder: 1,
    });

    const list = repo.listProviders();
    expect(list.map((r) => r.providerId)).toEqual(['a', 'b']);
  });

  it('gets provider by id and by providerId', () => {
    const created = repo.createProvider({
      providerId: 'anthropic',
      displayName: 'Anthropic',
      kind: 'built_in',
      authType: 'api_key',
    });

    expect(repo.getProvider(created.id)?.providerId).toBe('anthropic');
    expect(repo.getProviderByProviderId('anthropic')?.id).toBe(created.id);
    expect(repo.getProviderByProviderId('missing')).toBeNull();
  });

  it('updates a provider', () => {
    const created = repo.createProvider({
      providerId: 'anthropic',
      displayName: 'Anthropic',
      kind: 'built_in',
      authType: 'api_key',
    });

    const updated = repo.updateProvider(created.id, {
      displayName: 'Anthropic Inc',
      healthStatus: 'healthy',
    });
    expect(updated?.displayName).toBe('Anthropic Inc');
    expect(updated?.healthStatus).toBe('healthy');
  });

  it('update returns null for missing provider', () => {
    expect(repo.updateProvider('missing', { displayName: 'X' })).toBeNull();
  });

  it('deletes a provider', () => {
    const created = repo.createProvider({
      providerId: 'anthropic',
      displayName: 'Anthropic',
      kind: 'built_in',
      authType: 'api_key',
    });

    expect(repo.deleteProvider(created.id)).toBe(true);
    expect(repo.getProvider(created.id)).toBeNull();
    expect(repo.deleteProvider(created.id)).toBe(false);
  });

  it('setDefaultProvider clears others', () => {
    const a = repo.createProvider({
      providerId: 'a',
      displayName: 'A',
      kind: 'built_in',
      authType: 'none',
      isDefault: true,
    });
    const b = repo.createProvider({
      providerId: 'b',
      displayName: 'B',
      kind: 'built_in',
      authType: 'none',
    });

    expect(repo.getProvider(a.id)?.isDefault).toBe(true);
    repo.setDefaultProvider(b.id);
    expect(repo.getProvider(a.id)?.isDefault).toBe(false);
    expect(repo.getProvider(b.id)?.isDefault).toBe(true);
  });

  it('rejects duplicate providerId', () => {
    repo.createProvider({
      providerId: 'anthropic',
      displayName: 'Anthropic',
      kind: 'built_in',
      authType: 'api_key',
    });
    expect(() => {
      repo.createProvider({
        providerId: 'anthropic',
        displayName: 'Anthropic 2',
        kind: 'built_in',
        authType: 'api_key',
      });
    }).toThrow('already exists');
  });

  it('countProviders returns correct count', () => {
    expect(repo.countProviders()).toBe(0);
    repo.createProvider({ providerId: 'a', displayName: 'A', kind: 'built_in', authType: 'none' });
    expect(repo.countProviders()).toBe(1);
  });

  const base = {
    providerId: 'anthropic',
    displayName: 'Anthropic',
    kind: 'built_in',
    authType: 'api_key',
  } as const;
  const details = {
    baseUrl: 'https://example.test',
    configJson: '{"a":1}',
    customEndpointConfigJson: '{"b":2}',
  };

  it('keeps every field given on create', () => {
    const before = Date.now();
    const record = repo.createProvider({
      ...base,
      ...details,
      kind: 'custom_endpoint',
      authType: 'oauth',
      isEnabled: false,
      isDefault: true,
      sortOrder: 7,
    });

    expect(record).toEqual({
      ...base,
      ...details,
      id: record.id,
      kind: 'custom_endpoint',
      authType: 'oauth',
      isEnabled: false,
      isDefault: true,
      sortOrder: 7,
      healthStatus: 'unknown',
      createdAt: record.createdAt,
      updatedAt: record.createdAt,
    });
    expect(record.createdAt).toBeGreaterThanOrEqual(before);
    expect(repo.listProviders()).toEqual([record]);
  });

  it('rejects an unknown kind or auth type without saving', () => {
    expect(() => repo.createProvider({ ...base, kind: 'other' as 'built_in' })).toThrow(
      'Invalid kind "other". Must be one of: built_in, custom_endpoint'
    );
    const authError = 'Invalid authType "magic". Must be one of: api_key, oauth, none';
    expect(() => repo.createProvider({ ...base, authType: 'magic' as 'none' })).toThrow(authError);
    expect(repo.countProviders()).toBe(0);

    const { id } = repo.createProvider(base);
    expect(() => repo.updateProvider(id, { authType: 'magic' as 'none' })).toThrow(authError);
    expect(repo.getProvider(id)?.authType).toBe('api_key');
  });

  it('updates every editable field and leaves the rest alone', () => {
    const created = repo.createProvider(base);
    const changes = {
      ...details,
      displayName: 'Renamed',
      authType: 'none',
      isEnabled: false,
      isDefault: true,
      sortOrder: 3,
      healthStatus: 'unhealthy',
      lastHealthCheckAt: 111,
      needsLoginAt: 222,
    } as const;

    const updated = repo.updateProvider(created.id, changes);

    expect(updated).toEqual({ ...created, ...changes, updatedAt: expect.any(Number) });
    expect(repo.getProvider(created.id)).toEqual(updated);
    expect(repo.updateProvider(created.id, { isEnabled: true, isDefault: false })).toMatchObject({
      displayName: 'Renamed',
      isEnabled: true,
      isDefault: false,
    });
  });

  it('ignores columns that are not editable', () => {
    const created = repo.createProvider(base);
    const extra = { displayName: 'Renamed', id: 'x', providerId: 'x', kind: 'x', createdAt: 1 };

    const updated = repo.updateProvider(created.id, extra);

    expect(updated).toEqual({
      ...created,
      displayName: 'Renamed',
      updatedAt: expect.any(Number),
    });
  });

  it('clears optional details given as undefined but keeps required fields', () => {
    const { id } = repo.createProvider({ ...base, ...details });
    repo.updateProvider(id, { lastHealthCheckAt: 111, needsLoginAt: 222 });

    const updated = repo.updateProvider(id, {
      displayName: undefined,
      authType: undefined,
      isEnabled: undefined,
      isDefault: undefined,
      sortOrder: undefined,
      healthStatus: undefined,
      lastHealthCheckAt: undefined,
      baseUrl: undefined,
      configJson: undefined,
      customEndpointConfigJson: undefined,
      needsLoginAt: undefined,
    });

    expect(updated).toMatchObject({
      ...base,
      isEnabled: true,
      isDefault: false,
      sortOrder: 0,
      healthStatus: 'unknown',
      lastHealthCheckAt: 111,
    });
    for (const name of ['baseUrl', 'configJson', 'customEndpointConfigJson', 'needsLoginAt'])
      expect(Reflect.get(updated ?? {}, name)).toBeUndefined();
  });

  it('keeps updatedAt when an update names no fields', () => {
    const { id } = repo.createProvider(base);
    db.prepare('UPDATE providers SET updated_at = 5').run();

    expect(repo.updateProvider(id, {})?.updatedAt).toBe(5);
    expect(repo.updateProvider(id, { sortOrder: 1 })?.updatedAt).toBeGreaterThan(5);
  });

  it('notifies once for each write, including an empty update, and not for misses', () => {
    let changes = 0;
    reactiveDb.on('change:providers', () => changes++);
    const count = (write: () => unknown) => {
      changes = 0;
      write();
      return changes;
    };
    const { id } = repo.createProvider(base);

    expect(count(() => repo.createProvider({ ...base, providerId: 'b' }))).toBe(1);
    expect(count(() => repo.updateProvider(id, { sortOrder: 1 }))).toBe(1);
    expect(count(() => repo.updateProvider(id, {}))).toBe(1);
    expect(count(() => repo.updateProvider('missing', { sortOrder: 1 }))).toBe(0);
    expect(count(() => repo.setDefaultProvider(id))).toBe(1);
    expect(count(() => repo.deleteProvider(id))).toBe(1);
    expect(count(() => repo.deleteProvider(id))).toBe(0);
  });

  it('lists enabled providers in sort order', () => {
    repo.createProvider({ ...base, providerId: 'c', sortOrder: 2 });
    repo.createProvider({ ...base, providerId: 'off', isEnabled: false });
    repo.createProvider({ ...base, providerId: 'a', sortOrder: 1 });

    expect(repo.listEnabledProviders().map((record) => record.providerId)).toEqual(['a', 'c']);
  });

  it('checks whether a providerId is taken by another provider', () => {
    const { id } = repo.createProvider(base);

    expect(repo.isProviderIdTaken('anthropic')).toBe(true);
    expect(repo.isProviderIdTaken('anthropic', id)).toBe(false);
    expect(repo.isProviderIdTaken('anthropic', 'someone-else')).toBe(true);
    expect(repo.isProviderIdTaken('free')).toBe(false);
  });

  it('records a needed login by either identifier and clears it', () => {
    const { id } = repo.createProvider(base);

    expect(repo.getNeedsLoginAt('anthropic')).toBeNull();
    repo.setNeedsLogin('anthropic', 10);
    expect(repo.getNeedsLoginAt('anthropic')).toBe(10);
    repo.setNeedsLogin(id, 20);
    expect(repo.getNeedsLoginAt('anthropic')).toBe(20);
    repo.setNeedsLogin('anthropic', null);
    expect(repo.getNeedsLoginAt('anthropic')).toBeNull();
    repo.setNeedsLogin('missing', 30);
    expect(repo.getNeedsLoginAt('missing')).toBeNull();
  });

  it('refuses to make a missing provider the default', () => {
    const { id } = repo.createProvider({ ...base, isDefault: true });

    expect(() => repo.setDefaultProvider('missing')).toThrow('Provider missing not found');
    expect(repo.getProvider(id)?.isDefault).toBe(true);
  });
});
