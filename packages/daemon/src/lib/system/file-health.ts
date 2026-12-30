import fs from 'node:fs/promises';
import { getDataDir } from '../data-dir.ts';

type FileHealth = 'ok' | 'error' | 'stalled';
let pending: Promise<FileHealth> | undefined;

export function fileHealth(): Promise<FileHealth> {
  if (pending) return pending;
  pending = new Promise<FileHealth>((resolve) => {
    const timer = setTimeout(() => resolve('stalled'), 2_000);
    const finish = (status: FileHealth) => {
      clearTimeout(timer);
      pending = undefined;
      resolve(status);
    };
    void fs.realpath(getDataDir()).then(
      () => finish('ok'),
      () => finish('error')
    );
  });
  return pending;
}
