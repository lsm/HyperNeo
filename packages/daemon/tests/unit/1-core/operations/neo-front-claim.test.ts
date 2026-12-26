import { expect, test } from 'bun:test';
import { NeoFrontInputRepository } from '../../../../src/storage/repositories/neo-front-input-worker.ts';
import { createNeoTables } from '../../../../src/storage/schema/neo.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

test('only an unowned claim rejects the whole batch when one input already has an owner', () => {
  const db = new Database(':memory:');
  try {
    createNeoTables(db);
    const inputs = new NeoFrontInputRepository(db);
    inputs.accept('conversation', 'owned', true);
    inputs.accept('conversation', 'open', true);
    expect(inputs.claimUnowned('conversation', ['owned'], 'front')).toBe('claimed');
    const ids = ['open', 'owned'];
    expect(inputs.claimUnowned('conversation', ids, 'neo')).toBe('ineligible');
    expect(inputs.get('conversation', 'open')?.owner).toBeNull();
    expect(inputs.claim('conversation', ids, 'neo')).toBe('claimed');
    expect(inputs.get('conversation', 'open')?.owner).toBe('neo');
    expect(inputs.get('conversation', 'owned')?.owner).toBe('front');
  } finally {
    db.close();
  }
});
