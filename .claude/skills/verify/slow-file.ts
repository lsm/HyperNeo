import { strict as assert } from 'node:assert';
import { mock } from 'bun:test';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';

export async function observeSlowFile<T>(
  run: string,
  path: string | ((file: unknown) => boolean),
  method: 'open' | 'readFile' | 'writeFile' | 'lstat' | 'access' | 'stat' | 'mkdir' | 'realpath' | 'rename' | 'utimes',
  action: () => Promise<T>
) {
  const syncMethod = method === 'access' ? 'existsSync' : `${method}Sync` as const;
  const sync = fs[syncMethod];
  const async = fsp[method];
  const matches = typeof path === 'function' ? path : (file: unknown) => file === path;
  let syncCalls = 0;
  let asyncCalls = 0;
  mock.module('node:fs', () => ({
    ...fs,
    [syncMethod](file: unknown, ...args: unknown[]) {
      if (matches(file)) {
        syncCalls++;
        Bun.sleepSync(1200);
      }
      return Reflect.apply(sync, fs, [file, ...args]);
    },
  }));
  mock.module('node:fs/promises', () => ({
    ...fsp,
    async [method](file: unknown, ...args: unknown[]) {
      if (matches(file)) {
        asyncCalls++;
        await Bun.sleep(1200);
      }
      return Reflect.apply(async, fsp, [file, ...args]);
    },
  }));
  let last = performance.now();
  let maxGapMs = 0;
  const tick = () => {
    const now = performance.now();
    maxGapMs = Math.max(maxGapMs, now - last);
    last = now;
  };
  const timer = setInterval(tick, 5);
  try {
    const result = await action();
    tick();
    const observed = { method, syncCalls, asyncCalls, maxGapMs };
    const evidence = join(run, 'evidence');
    fs.mkdirSync(evidence, { recursive: true });
    fs.appendFileSync(join(evidence, 'slow-file.jsonl'), JSON.stringify(observed) + '\n');
    assert(syncCalls + asyncCalls > 0, JSON.stringify(observed));
    assert(maxGapMs < 500, JSON.stringify(observed));
    assert.equal(syncCalls, 0);
    return result;
  } finally {
    clearInterval(timer);
    mock.restore();
  }
}
