import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileExists } from './file-presence.ts';

const candidates = (bin: string, path = process.env.PATH ?? '') =>
  path.split(delimiter).flatMap((dir) => (dir ? [join(dir, bin)] : []));

export function findExecutableAtStartup(bin: string, path?: string): string | null {
  return candidates(bin, path).find((candidate) => existsSync(candidate)) ?? null;
}

export async function findExecutable(bin: string): Promise<string | null> {
  for (const candidate of candidates(bin)) if (await fileExists(candidate)) return candidate;
  return null;
}
