import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const daemon = fileURLToPath(new URL('../../../../', import.meta.url));

test('the private repository suite fails without reaching the installed gh when PATH skips its fake', () => {
  const root = mkdtempSync(join(tmpdir(), 'github-isolation-'));
  try {
    const temp = join(root, 'neo:session');
    const bin = join(root, 'bin');
    const config = join(root, 'gh');
    const calls = join(root, 'calls');
    for (const directory of [temp, bin, config]) mkdirSync(directory);
    writeFileSync(
      join(bin, 'gh'),
      '#!/bin/sh\nprintf "%s\\n" "$*" >> "$INSTALLED_GH_CALLS"\nexit 1\n',
      { mode: 0o755 }
    );
    const suite = spawnSync(
      process.execPath,
      [
        'node_modules/vitest/vitest.mjs',
        'run',
        'tests/unit/1-core/operations/neo-home-github.test.ts',
        '-t',
        'asks once and creates',
      ],
      {
        cwd: daemon,
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          TMPDIR: temp,
          TMP: temp,
          TEMP: temp,
          INSTALLED_GH_CALLS: calls,
          GH_TOKEN: '',
          GITHUB_TOKEN: '',
          GH_CONFIG_DIR: config,
        },
        encoding: 'utf8',
        timeout: 60000,
      }
    );
    expect(suite.status).toBe(1);
    expect(existsSync(calls)).toBe(false);
    expect(suite.stdout + suite.stderr).toContain('fake gh is not first on PATH');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 70000);
