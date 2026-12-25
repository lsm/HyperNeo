import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readGit } from '../../../../src/lib/read-git.ts';

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'read-git-'));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const slowGit = () => {
  writeFileSync(join(folder, 'git'), '#!/bin/sh\nexec sleep 20\n', { mode: 0o755 });
  return { PATH: `${folder}:${process.env.PATH}` };
};

describe('readGit', () => {
  test('returns what git printed and passes the given environment on', async () => {
    execFileSync('git', ['init', '-q', '-b', 'trunk'], { cwd: folder });
    expect(await readGit(folder, ['branch', '--show-current'])).toBe('trunk\n');
    const env = { PATH: process.env.PATH!, GIT_DIR: join(folder, 'missing') };
    await expect(readGit(folder, ['rev-parse', '--git-dir'], { env })).rejects.toThrow(
      'not a git repository'
    );
  });

  test('says why git failed, and names the command when git stays silent', async () => {
    await expect(readGit(folder, ['no-such-command'])).rejects.toThrow('is not a git command');
    execFileSync('git', ['init', '-q'], { cwd: folder });
    await expect(readGit(folder, ['config', '--get', 'absent.key'])).rejects.toThrow(
      'git config exited with code 1'
    );
  });

  test('refuses output past the limit instead of keeping it all or cutting it short', async () => {
    writeFileSync(join(folder, 'git'), '#!/bin/sh\nhead -c "$1" /dev/zero\n', { mode: 0o755 });
    const env = { PATH: `${folder}:${process.env.PATH}` };
    const limit = 16 * 1024 * 1024;
    expect((await readGit(folder, [String(limit)], { env })).length).toBe(limit);
    await expect(readGit(folder, [String(limit + 1)], { env })).rejects.toThrow(
      `printed more than ${limit} bytes`
    );
  });

  test('stops a command when its time or its caller runs out', async () => {
    const env = slowGit();
    const started = Date.now();
    await expect(readGit(folder, ['status'], { env, timeoutMs: 100 })).rejects.toThrow();
    const caller = new AbortController();
    const { signal } = caller;
    const gaveUp = new Error('the caller gave up');
    setTimeout(() => caller.abort(gaveUp), 100);
    const running = readGit(folder, ['status'], { env, signal, timeoutMs: null });
    await expect(running).rejects.toBe(gaveUp);
    await expect(readGit(folder, ['status'], { env, signal })).rejects.toBe(gaveUp);
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});
