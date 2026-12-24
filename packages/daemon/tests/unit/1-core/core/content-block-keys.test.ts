import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  rewriteProviderOnlyBlocks,
  stripDisallowedBlockKeys,
} from '../../../../src/lib/content-block-keys';
import {
  removeToolResultFromSessionFile,
  rewriteSessionFileForProviderSwitch,
  validateAndRepairSDKSession,
} from '../../../../src/lib/sdk-session-file-manager';
import type { Database } from '../../../../src/storage/database';

const toolUse = {
  type: 'tool_use',
  id: 'toolu_1',
  name: 'Bash',
  input: { command: 'ls' },
  cache_control: { type: 'ephemeral' },
};

describe('stripDisallowedBlockKeys', () => {
  test('drops keys the Anthropic API rejects on a tool_use block', () => {
    const block: { type: string; [key: string]: unknown } = {
      ...toolUse,
      text: '',
      thinking: 'planning',
    };
    expect(stripDisallowedBlockKeys(block)).toEqual(toolUse);
  });

  test('returns an allowed tool_use block and other block types unchanged', () => {
    const text = { type: 'text', text: 'hi', citations: [] };
    expect(stripDisallowedBlockKeys(toolUse)).toBe(toolUse);
    expect(stripDisallowedBlockKeys(text)).toBe(text);
  });
});

describe('rewriteProviderOnlyBlocks', () => {
  const standard = [
    { type: 'text', text: 'Looking up the weather.' },
    { type: 'thinking', thinking: 'Choose a tool', signature: 'signed' },
    toolUse,
    { type: 'tool_result', tool_use_id: toolUse.id, content: 'files' },
  ];
  const providerOnly = [
    { type: 'mcp_tool_use', id: 'mcpu_1', name: 'lookup', input: { query: 'weather' } },
    {
      type: 'mcp_tool_result',
      tool_use_id: 'mcpu_1',
      content: [{ type: 'text', text: 'Sunny' }],
    },
    { type: 'mcp_tool_result', tool_use_id: 'mcpu_2', content: 'Cloudy' },
  ];
  const notes = [
    { type: 'text', text: '[MCP tool call: lookup]' },
    { type: 'text', text: '[MCP tool result]\nSunny' },
    { type: 'text', text: '[MCP tool result]\nCloudy' },
  ];

  test.each([
    ['glm', 'anthropic', notes],
    ['deepseek', 'anthropic', notes],
    ['anthropic', 'anthropic', providerOnly],
    ['anthropic', 'glm', providerOnly],
    ['glm', 'deepseek', providerOnly],
  ] as const)('%s to %s rewrites only incompatible blocks', (source, target, expected) => {
    expect(rewriteProviderOnlyBlocks([...standard, ...providerOnly], source, target)).toEqual([
      ...standard,
      ...expected,
    ]);
  });
});

describe('rewriteSessionFileForProviderSwitch', () => {
  const workspace = '/tmp/test-workspace-block-keys';
  const sdkSessionId = 'block-keys-session';
  let file: string;
  let previous: string | undefined;

  beforeEach(() => {
    previous = process.env.TEST_SDK_SESSION_DIR;
    const root = join(
      process.env.TMPDIR || '/tmp/claude',
      `sdk-sessions-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    process.env.TEST_SDK_SESSION_DIR = root;
    const dir = join(root, 'projects', workspace.replace(/[/.]/g, '-'));
    mkdirSync(dir, { recursive: true });
    file = join(dir, `${sdkSessionId}.jsonl`);
  });

  afterEach(() => {
    const root = process.env.TEST_SDK_SESSION_DIR;
    if (root && existsSync(root)) rmSync(root, { recursive: true, force: true });
    if (previous === undefined) delete process.env.TEST_SDK_SESSION_DIR;
    else process.env.TEST_SDK_SESSION_DIR = previous;
  });

  test('a provider switch leaves tool_use history the new provider accepts', async () => {
    writeFileSync(
      file,
      `${JSON.stringify({
        type: 'assistant',
        uuid: 'assistant-1',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Listing.' },
            { ...toolUse, text: '', thinking: 'x' },
          ],
        },
      })}\n`,
      'utf-8'
    );

    expect(
      (await rewriteSessionFileForProviderSwitch(workspace, sdkSessionId, 'anthropic', 'glm'))
        .stripped
    ).toBe(true);
    const saved = JSON.parse(readFileSync(file, 'utf-8').trim());
    expect(saved.message.content).toEqual([{ type: 'text', text: 'Listing.' }, toolUse]);
  });

  test('an MCP result in a user transcript entry is replayed as text', async () => {
    const text = { type: 'text', text: 'Here is the result.' };
    const entry = {
      type: 'user',
      uuid: 'user-1',
      parentUuid: 'assistant-1',
      message: {
        role: 'user',
        content: [text, { type: 'mcp_tool_result', tool_use_id: 'mcpu_1', content: 'Sunny' }],
      },
    };
    writeFileSync(file, `${JSON.stringify(entry)}\n`);

    await rewriteSessionFileForProviderSwitch(workspace, sdkSessionId, 'glm', 'anthropic');

    expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual({
      ...entry,
      message: {
        role: 'user',
        content: [text, { type: 'text', text: '[MCP tool result]\nSunny' }],
      },
    });
  });

  test.each(['constructor', 'toString'])(
    'an unknown %s block stays as written while its tool_use sibling is cleaned',
    async (type) => {
      writeFileSync(
        file,
        `${JSON.stringify({
          type: 'assistant',
          uuid: 'assistant-1',
          message: {
            role: 'assistant',
            content: [
              { type, note: 'kept' },
              { ...toolUse, text: '' },
            ],
          },
        })}\n`,
        'utf-8'
      );

      expect(
        (await rewriteSessionFileForProviderSwitch(workspace, sdkSessionId, 'anthropic', 'glm'))
          .stripped
      ).toBe(true);
      const saved = JSON.parse(readFileSync(file, 'utf-8').trim());
      expect(saved.message.content).toEqual([{ type, note: 'kept' }, toolUse]);
    }
  );

  const line = (n: number, content: unknown) =>
    `${JSON.stringify({ type: 'assistant', uuid: `a${n}`, message: { role: 'assistant', content } })}\n`;
  const long = (n: number) => line(n, [{ type: 'text', text: 'x'.repeat(1_000_000) }]);
  const dirty = line(20, [{ type: 'thinking', thinking: 'old', signature: 's' }, toolUse]);
  const history = `${Array.from({ length: 20 }, (_, n) => long(n)).join('')}${dirty}${long(21)}`;
  const cleaned = history.replace(dirty, line(20, [toolUse]));

  test('other work runs while a long transcript is rewritten', async () => {
    writeFileSync(file, history);
    let turns = 0;
    let done = false;
    const tick = () => {
      turns++;
      if (!done) setImmediate(tick);
    };
    setImmediate(tick);
    const result = await rewriteSessionFileForProviderSwitch(
      workspace,
      sdkSessionId,
      'anthropic',
      'glm'
    );
    done = true;
    expect(result).toMatchObject({ stripped: true, thinkingBlocksRemoved: 1 });
    expect(readFileSync(file, 'utf-8') === cleaned).toBe(true);
    expect(readFileSync(result.backupPath!, 'utf-8') === history).toBe(true);
    expect(readdirSync(dirname(file)).sort()).toEqual(['backups', `${sdkSessionId}.jsonl`]);
    expect(turns).toBeGreaterThan(2);
  });

  test('a query that starts during the rewrite waits for the cleaned transcript', async () => {
    writeFileSync(file, history);
    const rewrite = rewriteSessionFileForProviderSwitch(
      workspace,
      sdkSessionId,
      'anthropic',
      'glm'
    );
    expect(readFileSync(file, 'utf-8') === history).toBe(true);
    const db = {} as Database;
    expect(await validateAndRepairSDKSession(workspace, sdkSessionId, 'session', db)).toEqual({
      valid: true,
    });
    expect(readFileSync(file, 'utf-8') === cleaned).toBe(true);
    await rewrite;
  });

  test('a line written during the rewrite is kept', async () => {
    writeFileSync(file, history);
    const rewrite = rewriteSessionFileForProviderSwitch(
      workspace,
      sdkSessionId,
      'anthropic',
      'glm'
    );
    appendFileSync(file, dirty);
    await rewrite;
    expect(readFileSync(file, 'utf-8') === cleaned + line(20, [toolUse])).toBe(true);
  });

  const replacementSize = () => {
    const name = readdirSync(dirname(file)).find((entry) => entry.endsWith('.tmp'));
    if (!name) return 0;
    return statSync(join(dirname(file), name), { throwIfNoEntry: false })?.size ?? 0;
  };
  const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

  test('lines another process writes while the cleaned transcript takes over are kept', async () => {
    writeFileSync(file, dirty);
    const count = 4_000;
    const writer = spawn(process.execPath, [
      '-e',
      `const fs = require('node:fs');
       const wait = new Int32Array(new SharedArrayBuffer(4));
       for (let n = 0; n < ${count}; n++) {
         fs.appendFileSync(${JSON.stringify(file)}, JSON.stringify({ late: n }) + '\\n');
         if (n % 4 === 0) Atomics.wait(wait, 0, 0, 1);
       }`,
    ]);
    let writing = true;
    const written = once(writer, 'exit').finally(() => {
      writing = false;
    });
    while (writing) {
      appendFileSync(file, dirty);
      await rewriteSessionFileForProviderSwitch(workspace, sdkSessionId, 'anthropic', 'glm');
    }
    expect(await written).toEqual([0, null]);
    const late = readFileSync(file, 'utf-8')
      .split('\n')
      .filter((entry) => entry.startsWith('{"late":'))
      .map((entry) => JSON.parse(entry).late as number)
      .sort((a, b) => a - b);
    expect(late.length).toBe(count);
  });

  test('an output removed during the rewrite stays removed and the history is still cleaned', async () => {
    const output = `${JSON.stringify({ type: 'user', uuid: 'output', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUse.id, content: 'secret output' }] } })}\n`;
    writeFileSync(file, history + output);
    const rewrite = rewriteSessionFileForProviderSwitch(
      workspace,
      sdkSessionId,
      'anthropic',
      'glm'
    );
    while (!replacementSize()) await nextTurn();
    const removal = removeToolResultFromSessionFile(workspace, sdkSessionId, 'output');
    expect(await removal).toBe(true);
    expect(await rewrite).toMatchObject({ stripped: true, thinkingBlocksRemoved: 1 });
    const saved = readFileSync(file, 'utf-8');
    expect(saved.startsWith(cleaned)).toBe(true);
    expect(saved).not.toContain('secret output');
  });

  test('an output removed while late lines are collected waits for them', async () => {
    const output = `${JSON.stringify({ type: 'user', uuid: 'output', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUse.id, content: 'secret output' }] } })}\n`;
    writeFileSync(file, history + output);
    const order: string[] = [];
    const rewrite = rewriteSessionFileForProviderSwitch(
      workspace,
      sdkSessionId,
      'anthropic',
      'glm'
    ).then(() => order.push('rewrite'));
    while (!replacementSize()) await nextTurn();
    while (replacementSize()) await nextTurn();
    await Promise.resolve(removeToolResultFromSessionFile(workspace, sdkSessionId, 'output')).then(
      () => order.push('removal')
    );
    await rewrite;
    expect(order).toEqual(['rewrite', 'removal']);
    expect(readFileSync(file, 'utf-8')).not.toContain('secret output');
  });

  test.each(Array.from({ length: 11 }, (_, n) => n))(
    'a line longer than one read is cleaned when its block name is split at byte %i',
    async (split) => {
      const head = JSON.stringify({ type: 'text', text: '' }).length;
      const start = line(1, []).indexOf('[]') + 1;
      const type = '{"type":'.length;
      const text = 'x'.repeat(8 * 1024 * 1024 - start - head - 1 - type - split);
      const content = [{ type: 'text', text }, { type: 'thinking', thinking: 'old' }, toolUse];
      writeFileSync(file, line(1, content) + long(2));
      expect(readFileSync(file).indexOf('"thinking"')).toBe(8 * 1024 * 1024 - split);
      await rewriteSessionFileForProviderSwitch(workspace, sdkSessionId, 'anthropic', 'glm');
      expect(readFileSync(file, 'utf-8') === line(1, [content[0], toolUse]) + long(2)).toBe(true);
    }
  );

  test('a transcript with nothing to clean stays the same file', async () => {
    writeFileSync(file, long(1));
    expect(
      await rewriteSessionFileForProviderSwitch(workspace, sdkSessionId, 'anthropic', 'glm')
    ).toEqual({ stripped: false, thinkingBlocksRemoved: 0, backupPath: null });
    expect(readdirSync(dirname(file))).toEqual([`${sdkSessionId}.jsonl`]);
  });
});
