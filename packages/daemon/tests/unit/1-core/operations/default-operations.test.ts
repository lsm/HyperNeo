import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import type { Database } from '../../../../src/storage/database.ts';
import type { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository.ts';
import {
  contributeDefaultOperations,
  createDatabaseOperationCatalog,
} from '../../../../src/lib/operations/database-catalog.ts';
import { contributeOperationNotes } from '../../../../src/lib/operations/catalog.ts';
import { defineOperation } from '../../../../src/lib/operations/registry.ts';

function operation(name: string, label: string) {
  return defineOperation({
    name,
    description: label,
    inputSchema: z.object({}).default({}),
    resultSchema: z.object({}),
    policy: { safetyClass: 'read' },
    execute: async () => ({}),
  });
}

const db = { getDatabase: () => ({}) } as unknown as Database;
const jobQueue = {} as JobQueueRepository;

describe('createDatabaseOperationCatalog', () => {
  test('adds contributed operations unless the caller supplies one of the same name', () => {
    const seen: Database[] = [];
    contributeDefaultOperations('test-extension', (database) => {
      seen.push(database);
      return [operation('contributed.read', 'default'), operation('shared.read', 'default')];
    });
    const registry = createDatabaseOperationCatalog(db, jobQueue, {}, [
      operation('shared.read', 'explicit'),
    ]);
    expect(seen).toEqual([db]);
    expect(registry.get('contributed.read')?.description).toBe('default');
    expect(registry.get('shared.read')?.description).toBe('explicit');
    expect(registry.entries.filter((entry) => entry.name === 'shared.read')).toHaveLength(1);
  });

  test('adds the notes of each extension to the operations it names and leaves the rest alone', () => {
    const text = (name: string) =>
      createDatabaseOperationCatalog(db, jobQueue, {}, [operation('noted.read', 'Read.')]).get(name)
        ?.description;
    const send = text('message.send');
    const inspect = text('daemon.session.inspect');
    contributeOperationNotes('a', { 'noted.read': 'A note.', 'message.send': 'A send note.' });
    contributeOperationNotes('b', { 'noted.read': 'B note.' });
    expect(text('noted.read')).toBe('Read.\nA note.\nB note.');
    expect(text('message.send')).toBe(`${send}\nA send note.`);
    expect(text('daemon.session.inspect')).toBe(inspect);
  });
});
