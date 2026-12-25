import { createBunSpawn } from './bun-backend.ts';
import { createNodeSpawn } from './node-backend.ts';
import type { SpawnFn } from './types.ts';
import { createWorkerSpawn } from './worker-backend.ts';

export type { SpawnFn, SpawnInput, SpawnProcess } from './types.ts';

declare const Bun: unknown | undefined;

export const spawnProcess: SpawnFn =
  typeof Bun !== 'undefined' ? createBunSpawn() : createNodeSpawn();

export const spawnInWorker: SpawnFn =
  typeof Bun !== 'undefined' ? createWorkerSpawn() : createNodeSpawn();
