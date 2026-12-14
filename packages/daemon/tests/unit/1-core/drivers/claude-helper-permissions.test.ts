import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLAUDE_DESKTOP_HELPER_ARCHIVE_REQUEST,
  CLAUDE_DESKTOP_HELPER_UNARCHIVE_REQUEST,
  CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF,
  CLAUDE_DESKTOP_WAKE_REQUEST,
  CLAUDE_RC_READ_REQUEST,
  CLAUDE_RC_TOGGLE_REQUEST,
} from '@hyperneo/prompts';
import {
  claudePendingTool,
  ensureClaudeHelperRules,
  HELPER_TOOLS,
} from '../../../../src/lib/drivers/claude-helper-permissions';

const tool = (name: string) => `mcp__ccd_session_mgmt__${name}`;

describe('HELPER_TOOLS', () => {
  test('names exactly the Desktop tools the helper brief and its requests ask for', () => {
    const asked = [
      CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF,
      CLAUDE_DESKTOP_HELPER_ARCHIVE_REQUEST,
      CLAUDE_DESKTOP_HELPER_UNARCHIVE_REQUEST,
      CLAUDE_DESKTOP_WAKE_REQUEST,
      CLAUDE_RC_READ_REQUEST,
      CLAUDE_RC_TOGGLE_REQUEST,
    ]
      .join('\n')
      .match(/\b(?:mcp__ccd_session_mgmt__)?(?:archive|unarchive|get|send|set)_[a-z_]+\b/g)!
      .map((name) => (name.startsWith('mcp__') ? name : tool(name)));
    expect([...HELPER_TOOLS].sort()).toEqual([...new Set(asked)].sort());
  });
});

describe('ensureClaudeHelperRules', () => {
  let root: string;
  let folder: string;
  let home: string;
  const path = () => join(folder, '.claude/settings.local.json');
  const read = () => JSON.parse(readFileSync(path(), 'utf8'));
  const put = (directory: string, name: string, value: unknown) => {
    mkdirSync(join(directory, '.claude'), { recursive: true });
    writeFileSync(
      join(directory, '.claude', name),
      typeof value === 'string' ? value : JSON.stringify(value)
    );
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'claude-helper-rules-'));
    folder = join(root, 'data/claude-desktop-helper');
    home = join(root, 'home');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test('creates the folder with one exact allow rule per tool and leaves the home alone', async () => {
    expect(await ensureClaudeHelperRules(folder, home)).toBeUndefined();
    expect(read()).toEqual({ permissions: { allow: [...HELPER_TOOLS] } });
    expect(existsSync(home)).toBe(false);
  });

  test('adds only missing rules and keeps every other key', async () => {
    put(folder, 'settings.local.json', {
      env: { KEEP: 'yes' },
      permissions: { allow: ['Read(/notes)', tool('get_session')], defaultMode: 'auto' },
    });
    expect(await ensureClaudeHelperRules(folder, home)).toBeUndefined();
    expect(read()).toEqual({
      env: { KEEP: 'yes' },
      permissions: {
        allow: [
          'Read(/notes)',
          tool('get_session'),
          ...HELPER_TOOLS.filter((name) => name !== tool('get_session')),
        ],
        defaultMode: 'auto',
      },
    });
  });

  test('does not rewrite a file that already has every rule', async () => {
    await ensureClaudeHelperRules(folder, home);
    const before = statSync(path()).ino;
    await ensureClaudeHelperRules(folder, home);
    expect(statSync(path()).ino).toBe(before);
  });

  test.each([
    ['deny', tool('archive_session')],
    ['ask', tool('archive_session')],
    ['deny', `${tool('archive')}*`],
  ] as const)('reports a folder %s rule %s instead of overriding it', async (kind, rule) => {
    put(folder, 'settings.local.json', { permissions: { [kind]: [rule] } });
    const problem = await ensureClaudeHelperRules(folder, home);
    expect(problem).toContain(`${kind} rule for ${tool('archive_session')}`);
    expect(problem).not.toContain('get_session');
    expect(read().permissions[kind]).toEqual([rule]);
    expect(read().permissions.allow).toEqual(
      HELPER_TOOLS.filter((name) => name !== tool('archive_session'))
    );
  });

  test('reports a deny for the whole server in the user settings without writing there', async () => {
    const own = { permissions: { deny: ['mcp__ccd_session_mgmt'] } };
    put(home, 'settings.json', own);
    const problem = await ensureClaudeHelperRules(folder, home);
    for (const name of HELPER_TOOLS) expect(problem).toContain(name);
    expect(JSON.parse(readFileSync(join(home, '.claude/settings.json'), 'utf8'))).toEqual(own);
  });

  test.each(['{ "env": { "KEY": "hidden', { permissions: { deny: 'hidden' } }])(
    'reports user settings it cannot read without quoting them and still prepares the folder',
    async (value) => {
      put(home, 'settings.json', value);
      const problem = await ensureClaudeHelperRules(folder, home);
      expect(problem).toContain('could not read ~/.claude/settings.json');
      expect(problem).not.toContain('hidden');
      expect(read().permissions.allow).toEqual([...HELPER_TOOLS]);
    }
  );

  test.each(['{ broken', { permissions: { allow: 'everything' } }])(
    'reports settings it cannot extend and leaves them as they were',
    async (value) => {
      put(folder, 'settings.local.json', value);
      const before = readFileSync(path(), 'utf8');
      const problem = await ensureClaudeHelperRules(folder, home);
      expect(problem).toContain('could not check the allow rules');
      for (const name of HELPER_TOOLS) expect(problem).toContain(name);
      expect(readFileSync(path(), 'utf8')).toBe(before);
    }
  );
});

describe('claudePendingTool', () => {
  const use = (id: string, name: string) =>
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name }] } });
  const result = (id: string) =>
    JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: id }] },
    });

  test('names the tool call that has no result yet', () => {
    expect(
      claudePendingTool(['cut off', use('a', tool('get_session')), result('a'), use('b', 'Bash')])
    ).toBe('Bash');
    expect(claudePendingTool([use('a', 'Bash'), result('a'), ''])).toBeUndefined();
  });
});
