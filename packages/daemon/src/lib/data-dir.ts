import { homedir } from 'node:os';
import { join } from 'node:path';

export const DATA_DIR_NAME = '.hyperneo';

export function resolveDataDir(home: string = homedir()): string {
  return join(home, DATA_DIR_NAME);
}

export function getDataDir(): string {
  return process.env.HYPERNEO_DATA_DIR || resolveDataDir();
}

export function resolveWorkerRoot(home: string = homedir()): string {
  return join(home, 'HyperNeo', 'Workers');
}

export function workerRoot(): string {
  if (process.env.HYPERNEO_WORKER_ROOT) return process.env.HYPERNEO_WORKER_ROOT;
  const dataDir = process.env.HYPERNEO_DATA_DIR;
  return dataDir ? join(dataDir, 'Workers') : resolveWorkerRoot();
}
