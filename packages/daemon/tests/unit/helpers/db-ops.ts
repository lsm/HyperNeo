import assert from 'node:assert/strict';
import { DB_OPS as loaders } from '../../../src/storage/db-gateway/db-ops.ts';

export const DB_OPS = new Map(
  await Promise.all(
    [...loaders].map(async ([name, load]) => {
      const op = await load();
      assert.equal(op.name, name);
      return [name, op] as const;
    })
  )
);
