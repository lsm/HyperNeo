import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  rewriteProviderOnlyBlocks,
  stripDisallowedBlockKeys,
} from '../../../../src/lib/content-block-keys';
import {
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

  test('a transcript with nothing to clean stays the same file', async () => {
    writeFileSync(file, long(1));
    expect(
      await rewriteSessionFileForProviderSwitch(workspace, sdkSessionId, 'anthropic', 'glm')
    ).toEqual({ stripped: false, thinkingBlocksRemoved: 0, backupPath: null });
    expect(readdirSync(dirname(file))).toEqual([`${sdkSessionId}.jsonl`]);
  });
});
