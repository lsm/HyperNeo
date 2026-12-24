import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  validateSDKSessionFile,
  getSDKSessionFilePath,
  repairSDKSessionFile,
  validateAndRepairSDKSession,
  deleteSDKSessions,
  rewriteSessionFileForProviderSwitch,
  archiveSDKSessions,
  removeToolResultFromSessionFile,
  truncateSessionFileAtMessage,
  messageUuidExistsInSessionFile,
  findSDKSessionFileGlobally,
  recoverSDKSessionFile,
  sanitizeAssistantUsageInSDKSessionFile,
} from '../../../../src/lib/sdk-session-file-manager';
import type { Database } from '../../../../src/storage/database';

const TMP_DIR = process.env.TMPDIR || '/tmp/claude';

describe('SDK Session File Manager', () => {
  const testWorkspacePath = '/tmp/test-workspace-sdk-validation';
  const testSdkSessionId = 'test-sdk-session-validation';
  let testSessionDir: string;
  let testSessionFile: string;
  let originalTestSdkSessionDir: string | undefined;

  beforeEach(() => {
    const testSdkDir = join(
      TMP_DIR,
      `sdk-sessions-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    originalTestSdkSessionDir = process.env.TEST_SDK_SESSION_DIR;
    process.env.TEST_SDK_SESSION_DIR = testSdkDir;

    const projectKey = testWorkspacePath.replace(/[/.]/g, '-');
    testSessionDir = join(testSdkDir, 'projects', projectKey);
    mkdirSync(testSessionDir, { recursive: true });
    testSessionFile = join(testSessionDir, `${testSdkSessionId}.jsonl`);
  });

  afterEach(() => {
    if (process.env.TEST_SDK_SESSION_DIR && existsSync(process.env.TEST_SDK_SESSION_DIR)) {
      try {
        rmSync(process.env.TEST_SDK_SESSION_DIR, { recursive: true, force: true });
      } catch {}
    }

    if (originalTestSdkSessionDir !== undefined) {
      process.env.TEST_SDK_SESSION_DIR = originalTestSdkSessionDir;
    } else {
      delete process.env.TEST_SDK_SESSION_DIR;
    }
  });

  describe('getSDKSessionFilePath', () => {
    test('should construct correct path with workspace encoding', async () => {
      const path = getSDKSessionFilePath('/Users/test/project', 'session-123');
      expect(path).toContain('projects/-Users-test-project/session-123.jsonl');
    });

    test('should handle dots and slashes in workspace path', async () => {
      const path = getSDKSessionFilePath('/Users/test/.hidden/project', 'session-123');
      expect(path).toContain('projects/-Users-test--hidden-project');
    });
  });

  describe('sanitizeAssistantUsageInSDKSessionFile', () => {
    test('adds default usage to legacy assistant messages', async () => {
      const messages = [
        JSON.stringify({
          type: 'user',
          uuid: 'user-1',
          message: { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'assistant-1',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Hi' }] },
        }),
      ];
      writeFileSync(testSessionFile, `${messages.join('\n')}\n`, 'utf-8');

      const result = await sanitizeAssistantUsageInSDKSessionFile(
        testWorkspacePath,
        testSdkSessionId
      );

      expect(result.success).toBe(true);
      expect(result.sanitizedCount).toBe(1);
      const lines = readFileSync(testSessionFile, 'utf-8').trim().split('\n');
      const assistant = JSON.parse(lines[1]);
      expect(assistant.message.usage).toEqual({ input_tokens: 0, output_tokens: 0 });
    });

    test('preserves existing usage fields while filling missing token counts', async () => {
      writeFileSync(
        testSessionFile,
        `${JSON.stringify({
          type: 'assistant',
          uuid: 'assistant-1',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Hi' }],
            usage: { input_tokens: 42, cache_creation_input_tokens: 7 },
          },
        })}\n`,
        'utf-8'
      );

      const result = await sanitizeAssistantUsageInSDKSessionFile(
        testWorkspacePath,
        testSdkSessionId
      );

      expect(result.success).toBe(true);
      expect(result.sanitizedCount).toBe(1);
      const assistant = JSON.parse(readFileSync(testSessionFile, 'utf-8').trim());
      expect(assistant.message.usage).toEqual({
        input_tokens: 42,
        cache_creation_input_tokens: 7,
        output_tokens: 0,
      });
    });

    test('does not rewrite file when all assistant messages already have valid usage', async () => {
      const original = `${JSON.stringify({
        type: 'assistant',
        uuid: 'assistant-1',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Hi' }],
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      })}\n`;
      writeFileSync(testSessionFile, original, 'utf-8');
      const before = readFileSync(testSessionFile, 'utf-8');

      const result = await sanitizeAssistantUsageInSDKSessionFile(
        testWorkspacePath,
        testSdkSessionId
      );

      expect(result.success).toBe(true);
      expect(result.sanitizedCount).toBe(0);
      expect(readFileSync(testSessionFile, 'utf-8')).toBe(before);
    });

    test('replaces non-numeric and invalid token values with 0', async () => {
      writeFileSync(
        testSessionFile,
        `${JSON.stringify({
          type: 'assistant',
          uuid: 'assistant-1',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Hi' }],
            usage: { input_tokens: 'not-a-number', output_tokens: Number.NaN },
          },
        })}\n`,
        'utf-8'
      );

      const result = await sanitizeAssistantUsageInSDKSessionFile(
        testWorkspacePath,
        testSdkSessionId
      );

      expect(result.success).toBe(true);
      expect(result.sanitizedCount).toBe(1);
      const assistant = JSON.parse(readFileSync(testSessionFile, 'utf-8').trim());
      expect(assistant.message.usage.input_tokens).toBe(0);
      expect(assistant.message.usage.output_tokens).toBe(0);
    });

    test('does not rewrite non-existent session files', async () => {
      const result = await sanitizeAssistantUsageInSDKSessionFile(
        testWorkspacePath,
        'nonexistent-session'
      );

      expect(result.success).toBe(true);
      expect(result.filePath).toBeNull();
      expect(result.sanitizedCount).toBe(0);
    });
  });

  describe('validateSDKSessionFile', () => {
    test('should return valid for non-existent file', async () => {
      const result = await validateSDKSessionFile(testWorkspacePath, 'nonexistent-session');
      expect(result.valid).toBe(true);
      expect(result.orphanedToolResults).toHaveLength(0);
    });

    test('should return valid for file with matching tool_use/tool_result pairs', async () => {
      const messages = [
        JSON.stringify({
          type: 'user',
          uuid: 'user-1',
          message: { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'assistant-1',
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tool_001', name: 'Bash', input: {} }],
          },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'user-2',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'tool_001',
                content: 'result',
              },
            ],
          },
        }),
      ];

      writeFileSync(testSessionFile, messages.join('\n') + '\n', 'utf-8');

      const result = await validateSDKSessionFile(testWorkspacePath, testSdkSessionId);
      expect(result.valid).toBe(true);
      expect(result.orphanedToolResults).toHaveLength(0);
    });

    test('should detect orphaned tool_result (missing tool_use)', async () => {
      const messages = [
        JSON.stringify({
          type: 'user',
          uuid: 'user-1',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'orphan_tool_001',
                content: 'result',
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'assistant-1',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Response' }],
          },
        }),
      ];

      writeFileSync(testSessionFile, messages.join('\n') + '\n', 'utf-8');

      const result = await validateSDKSessionFile(testWorkspacePath, testSdkSessionId);
      expect(result.valid).toBe(false);
      expect(result.orphanedToolResults).toHaveLength(1);
      expect(result.orphanedToolResults[0].toolUseId).toBe('orphan_tool_001');
      expect(result.orphanedToolResults[0].messageUuid).toBe('user-1');
    });

    test('should detect multiple orphaned tool_results', async () => {
      const messages = [
        JSON.stringify({
          type: 'user',
          uuid: 'user-1',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'orphan_001',
                content: 'result 1',
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'user-2',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'orphan_002',
                content: 'result 2',
              },
            ],
          },
        }),
      ];

      writeFileSync(testSessionFile, messages.join('\n') + '\n', 'utf-8');

      const result = await validateSDKSessionFile(testWorkspacePath, testSdkSessionId);
      expect(result.valid).toBe(false);
      expect(result.orphanedToolResults).toHaveLength(2);
    });

    test('should handle mixed valid and orphaned tool_results', async () => {
      const messages = [
        JSON.stringify({
          type: 'assistant',
          uuid: 'assistant-1',
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'valid_tool', name: 'Bash', input: {} }],
          },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'user-1',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'valid_tool',
                content: 'valid',
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'user-2',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'orphan_tool',
                content: 'orphan',
              },
            ],
          },
        }),
      ];

      writeFileSync(testSessionFile, messages.join('\n') + '\n', 'utf-8');

      const result = await validateSDKSessionFile(testWorkspacePath, testSdkSessionId);
      expect(result.valid).toBe(false);
      expect(result.orphanedToolResults).toHaveLength(1);
      expect(result.orphanedToolResults[0].toolUseId).toBe('orphan_tool');
    });

    test('should handle queue-operation messages (skip them)', async () => {
      const messages = [
        JSON.stringify({ type: 'queue-operation', operation: 'enqueue' }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'assistant-1',
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tool_001', name: 'Bash', input: {} }],
          },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'user-1',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'tool_001',
                content: 'result',
              },
            ],
          },
        }),
      ];

      writeFileSync(testSessionFile, messages.join('\n') + '\n', 'utf-8');

      const result = await validateSDKSessionFile(testWorkspacePath, testSdkSessionId);
      expect(result.valid).toBe(true);
    });

    test('reports a malformed tool line and keeps validating the rest', async () => {
      const content = [
        '{"type":"assistant","uuid":"a1","message":{"content":[{"type":"tool_use","id":"t1"}]}}',
        '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t9"',
        '{"type":"user","uuid":"u1","message":{"content":[{"type":"tool_result","tool_use_id":"t1"}]}}',
      ].join('\n');

      writeFileSync(testSessionFile, content + '\n', 'utf-8');

      const result = await validateSDKSessionFile(testWorkspacePath, testSdkSessionId);
      expect(result.errors.length).toBeGreaterThan(0);
      expect(result.errors[0]).toContain('Failed to parse line 1');
    });
  });

  describe('repairSDKSessionFile', () => {
    const createMockDb = (messages: Array<{ type: string; uuid: string; message: unknown }>) => {
      return {
        getSDKMessages: () => ({
          messages: messages.map((m) => ({
            ...m,
            timestamp: Date.now(),
          })),
          hasMore: false,
        }),
      } as unknown as Database;
    };

    test('should return success for already valid file', async () => {
      const messages = [
        JSON.stringify({
          type: 'assistant',
          uuid: 'a1',
          message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash' }] },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          message: { content: [{ type: 'tool_result', tool_use_id: 't1' }] },
        }),
      ];
      writeFileSync(testSessionFile, messages.join('\n') + '\n', 'utf-8');

      const mockDb = createMockDb([]);
      const result = await repairSDKSessionFile(
        testWorkspacePath,
        testSdkSessionId,
        'hyperneo-session-1',
        mockDb
      );

      expect(result.success).toBe(true);
      expect(result.repairedCount).toBe(0);
      expect(result.backupPath).toBeNull();
    });

    test('should create backup before repair', async () => {
      const messages = [
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          parentUuid: 'missing-parent',
          cwd: testWorkspacePath,
          message: {
            content: [{ type: 'tool_result', tool_use_id: 'orphan_t1' }],
          },
        }),
      ];
      writeFileSync(testSessionFile, messages.join('\n') + '\n', 'utf-8');

      const mockDb = createMockDb([
        {
          type: 'assistant',
          uuid: 'missing-parent',
          message: {
            content: [{ type: 'tool_use', id: 'orphan_t1', name: 'TaskOutput' }],
          },
        },
      ]);

      const result = await repairSDKSessionFile(
        testWorkspacePath,
        testSdkSessionId,
        'hyperneo-session-1',
        mockDb
      );

      expect(result.backupPath).not.toBeNull();
      expect(existsSync(result.backupPath!)).toBe(true);
    });

    test('should insert missing tool_use message', async () => {
      const messages = [
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          parentUuid: 'missing-parent',
          cwd: testWorkspacePath,
          version: '2.1.1',
          gitBranch: 'test-branch',
          slug: 'test-slug',
          message: {
            content: [{ type: 'tool_result', tool_use_id: 'orphan_t1' }],
          },
        }),
      ];
      writeFileSync(testSessionFile, messages.join('\n') + '\n', 'utf-8');

      const mockDb = createMockDb([
        {
          type: 'assistant',
          uuid: 'recovered-assistant-uuid',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'orphan_t1',
                name: 'TaskOutput',
                input: {},
              },
            ],
          },
        },
      ]);

      const result = await repairSDKSessionFile(
        testWorkspacePath,
        testSdkSessionId,
        'hyperneo-session-1',
        mockDb
      );

      expect(result.success).toBe(true);
      expect(result.repairedCount).toBe(1);

      const repairedContent = readFileSync(testSessionFile, 'utf-8');
      const lines = repairedContent.split('\n').filter((l) => l.trim());

      expect(lines.length).toBe(2);

      const firstMsg = JSON.parse(lines[0]);
      const secondMsg = JSON.parse(lines[1]);

      expect(firstMsg.type).toBe('assistant');
      expect(firstMsg.uuid).toBe('recovered-assistant-uuid');
      expect(firstMsg.message.content[0].type).toBe('tool_use');
      expect(firstMsg.message.content[0].id).toBe('orphan_t1');

      expect(secondMsg.type).toBe('user');
      expect(secondMsg.parentUuid).toBe('recovered-assistant-uuid');
    });

    test('should report error when tool_use not found in DB', async () => {
      const messages = [
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          parentUuid: 'missing-parent',
          message: {
            content: [{ type: 'tool_result', tool_use_id: 'unfindable_tool' }],
          },
        }),
      ];
      writeFileSync(testSessionFile, messages.join('\n') + '\n', 'utf-8');

      const mockDb = createMockDb([]);

      const result = await repairSDKSessionFile(
        testWorkspacePath,
        testSdkSessionId,
        'hyperneo-session-1',
        mockDb
      );

      expect(result.success).toBe(false);
      expect(result.repairedCount).toBe(0);
      expect(result.errors.length).toBeGreaterThan(0);
      expect(result.errors[0]).toContain('Could not find tool_use message for unfindable_tool');
    });

    test('recovers a tool_use missing from the DB out of the transcript request blob', async () => {
      const assistantContent = [
        { type: 'thinking', thinking: 'plan', signature: 'sig-abc' },
        { type: 'tool_use', id: 'blob_t1', name: 'Bash', input: { command: 'ls' } },
      ];
      const lines = [
        JSON.stringify({ type: 'user', uuid: 'u0', message: { role: 'user', content: 'go' } }),
        JSON.stringify({
          type: 'api-request-blob',
          sessionId: testSdkSessionId,
          hash: 'h1',
          message: { role: 'assistant', content: assistantContent },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          parentUuid: 'lost-assistant',
          message: { content: [{ type: 'tool_result', tool_use_id: 'blob_t1' }] },
        }),
      ];
      writeFileSync(testSessionFile, lines.join('\n') + '\n', 'utf-8');

      const result = await repairSDKSessionFile(
        testWorkspacePath,
        testSdkSessionId,
        'hyperneo-session-1',
        createMockDb([])
      );

      expect(result).toMatchObject({ success: true, repairedCount: 1 });
      expect((await validateSDKSessionFile(testWorkspacePath, testSdkSessionId)).valid).toBe(true);
      const repaired = readFileSync(testSessionFile, 'utf-8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      const inserted = repaired[2];
      expect(inserted.type).toBe('assistant');
      expect(inserted.message.content).toEqual(assistantContent);
      expect(repaired[3].parentUuid).toBe(inserted.uuid);
      expect(inserted.parentUuid).toBe('u0');
    });

    test('chains two restored assistant lines that feed one result line', async () => {
      const blob = (id: string) =>
        JSON.stringify({
          type: 'api-request-blob',
          sessionId: testSdkSessionId,
          hash: id,
          message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash' }] },
        });
      const lines = [
        JSON.stringify({ type: 'user', uuid: 'u0', message: { role: 'user', content: 'go' } }),
        blob('two_a'),
        blob('two_b'),
        JSON.stringify({
          type: 'user',
          uuid: 'r1',
          parentUuid: 'lost-assistant',
          message: {
            content: [
              { type: 'tool_result', tool_use_id: 'two_a' },
              { type: 'tool_result', tool_use_id: 'two_b' },
            ],
          },
        }),
      ];
      writeFileSync(testSessionFile, lines.join('\n') + '\n', 'utf-8');

      await repairSDKSessionFile(
        testWorkspacePath,
        testSdkSessionId,
        'hyperneo-session-1',
        createMockDb([])
      );

      const repaired = readFileSync(testSessionFile, 'utf-8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      const [restoredA, restoredB, result] = repaired.slice(3);
      expect(restoredA.message.content[0].id).toBe('two_a');
      expect(restoredB.message.content[0].id).toBe('two_b');
      expect(restoredA.parentUuid).toBe('u0');
      expect(restoredB.parentUuid).toBe(restoredA.uuid);
      expect(result.parentUuid).toBe(restoredB.uuid);
    });

    test('links a restored assistant line past a sidechain entry', async () => {
      const lines = [
        JSON.stringify({ type: 'user', uuid: 'u0', message: { role: 'user', content: 'go' } }),
        JSON.stringify({
          type: 'user',
          uuid: 'side1',
          parentUuid: null,
          isSidechain: true,
          message: { role: 'user', content: 'subagent' },
        }),
        JSON.stringify({
          type: 'api-request-blob',
          sessionId: testSdkSessionId,
          hash: 'h1',
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'side_t1', name: 'Bash' }],
          },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'r1',
          parentUuid: 'lost-assistant',
          message: { content: [{ type: 'tool_result', tool_use_id: 'side_t1' }] },
        }),
      ];
      writeFileSync(testSessionFile, lines.join('\n') + '\n', 'utf-8');

      await repairSDKSessionFile(
        testWorkspacePath,
        testSdkSessionId,
        'hyperneo-session-1',
        createMockDb([])
      );

      const repaired = readFileSync(testSessionFile, 'utf-8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      expect(repaired[3].type).toBe('assistant');
      expect(repaired[3].parentUuid).toBe('u0');
    });

    test('restores a parallel tool_use message once for all of its results', async () => {
      const lines = [
        JSON.stringify({
          type: 'api-request-blob',
          sessionId: testSdkSessionId,
          hash: 'h1',
          message: {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'par_a', name: 'Bash', input: {} },
              { type: 'tool_use', id: 'par_b', name: 'Bash', input: {} },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'r1',
          parentUuid: 'lost-assistant',
          message: { content: [{ type: 'tool_result', tool_use_id: 'par_a' }] },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'r2',
          parentUuid: 'r1',
          message: { content: [{ type: 'tool_result', tool_use_id: 'par_b' }] },
        }),
      ];
      writeFileSync(testSessionFile, lines.join('\n') + '\n', 'utf-8');

      const result = await repairSDKSessionFile(
        testWorkspacePath,
        testSdkSessionId,
        'hyperneo-session-1',
        createMockDb([])
      );

      expect(result).toMatchObject({ success: true, repairedCount: 2 });
      const repaired = readFileSync(testSessionFile, 'utf-8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      expect(repaired.map((line) => line.type)).toEqual([
        'api-request-blob',
        'assistant',
        'user',
        'user',
      ]);
      expect(repaired[2].parentUuid).toBe(repaired[1].uuid);
      expect(repaired[3].parentUuid).toBe('r1');
    });

    test('restores a parallel tool_use message once when one line holds both results', async () => {
      const lines = [
        JSON.stringify({
          type: 'api-request-blob',
          sessionId: testSdkSessionId,
          hash: 'h1',
          message: {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'one_a', name: 'Bash', input: {} },
              { type: 'tool_use', id: 'one_b', name: 'Bash', input: {} },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'r1',
          parentUuid: 'lost-assistant',
          message: {
            content: [
              { type: 'tool_result', tool_use_id: 'one_a' },
              { type: 'tool_result', tool_use_id: 'one_b' },
            ],
          },
        }),
      ];
      writeFileSync(testSessionFile, lines.join('\n') + '\n', 'utf-8');

      await repairSDKSessionFile(
        testWorkspacePath,
        testSdkSessionId,
        'hyperneo-session-1',
        createMockDb([])
      );

      const repaired = readFileSync(testSessionFile, 'utf-8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      expect(repaired.map((line) => line.type)).toEqual(['api-request-blob', 'assistant', 'user']);
      expect(repaired[2].parentUuid).toBe(repaired[1].uuid);
    });

    test('fails and names the tool_use it could not restore when only some come back', async () => {
      const lines = [
        JSON.stringify({
          type: 'api-request-blob',
          sessionId: testSdkSessionId,
          hash: 'h1',
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'mix_a', name: 'Bash', input: {} }],
          },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'r1',
          parentUuid: 'lost-assistant',
          message: {
            content: [
              { type: 'tool_result', tool_use_id: 'mix_a' },
              { type: 'tool_result', tool_use_id: 'mix_b' },
            ],
          },
        }),
      ];
      writeFileSync(testSessionFile, lines.join('\n') + '\n', 'utf-8');

      const result = await repairSDKSessionFile(
        testWorkspacePath,
        testSdkSessionId,
        'hyperneo-session-1',
        createMockDb([])
      );

      expect(result.success).toBe(false);
      expect(result.errors.join('; ')).toContain('Could not find tool_use message for mix_b');
      expect((await validateSDKSessionFile(testWorkspacePath, testSdkSessionId)).valid).toBe(false);
    });

    test('keeps only the newest two backups of the repaired session', async () => {
      writeFileSync(
        testSessionFile,
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          message: { content: [{ type: 'tool_result', tool_use_id: 'kept' }] },
        }) + '\n',
        'utf-8'
      );
      const backupDir = join(testSessionDir, 'backups');
      mkdirSync(backupDir, { recursive: true });
      const own = `${testSdkSessionId}.jsonl.backup.`;
      for (const stamp of ['2020-01-01', '2020-01-02', '2020-01-03']) {
        writeFileSync(join(backupDir, `${own}${stamp}`), 'old');
      }
      writeFileSync(join(backupDir, 'other-session.jsonl.backup.2020-01-01'), 'other');
      writeFileSync(join(backupDir, 'notes.txt'), 'keep');

      const result = await repairSDKSessionFile(
        testWorkspacePath,
        testSdkSessionId,
        'hyperneo-session-1',
        createMockDb([
          {
            type: 'assistant',
            uuid: 'kept-assistant',
            message: { content: [{ type: 'tool_use', id: 'kept', name: 'Bash' }] },
          },
        ])
      );

      expect(result.success).toBe(true);
      expect(readdirSync(backupDir).sort()).toEqual(
        [
          'notes.txt',
          'other-session.jsonl.backup.2020-01-01',
          `${own}2020-01-03`,
          result.backupPath!.split('/').pop()!,
        ].sort()
      );
    });

    test('a failed repair leaves the transcript and its backups untouched', async () => {
      const transcript =
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          message: { content: [{ type: 'tool_result', tool_use_id: 'gone' }] },
        }) + '\n';
      writeFileSync(testSessionFile, transcript, 'utf-8');
      const backupDir = join(testSessionDir, 'backups');
      mkdirSync(backupDir, { recursive: true });
      const own = `${testSdkSessionId}.jsonl.backup.`;
      writeFileSync(join(backupDir, `${own}2020-01-01`), 'good');
      writeFileSync(join(backupDir, `${own}2020-01-02`), 'broken');

      const result = await repairSDKSessionFile(
        testWorkspacePath,
        testSdkSessionId,
        'hyperneo-session-1',
        createMockDb([])
      );

      expect(result.success).toBe(false);
      expect(readdirSync(backupDir).sort()).toEqual([`${own}2020-01-01`, `${own}2020-01-02`]);
      expect(readFileSync(testSessionFile, 'utf-8')).toBe(transcript);
    });
  });

  describe('validateAndRepairSDKSession', () => {
    test('should return true for valid session', async () => {
      const messages = [
        JSON.stringify({
          type: 'assistant',
          uuid: 'a1',
          message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash' }] },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          message: { content: [{ type: 'tool_result', tool_use_id: 't1' }] },
        }),
      ];
      writeFileSync(testSessionFile, messages.join('\n') + '\n', 'utf-8');

      const mockDb = {
        getSDKMessages: () => ({ messages: [], hasMore: false }),
      } as unknown as Database;

      const result = await validateAndRepairSDKSession(
        testWorkspacePath,
        testSdkSessionId,
        'hyperneo-session-1',
        mockDb
      );

      expect(result).toEqual({ valid: true });
    });

    test('should return true after successful repair', async () => {
      const messages = [
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          parentUuid: 'missing-parent',
          cwd: testWorkspacePath,
          message: {
            content: [{ type: 'tool_result', tool_use_id: 'orphan_t1' }],
          },
        }),
      ];
      writeFileSync(testSessionFile, messages.join('\n') + '\n', 'utf-8');

      const mockDb = {
        getSDKMessages: () => ({
          messages: [
            {
              type: 'assistant',
              uuid: 'recovered-uuid',
              message: {
                content: [{ type: 'tool_use', id: 'orphan_t1', name: 'TaskOutput' }],
              },
              timestamp: Date.now(),
            },
          ],
          hasMore: false,
        }),
      } as unknown as Database;

      const result = await validateAndRepairSDKSession(
        testWorkspacePath,
        testSdkSessionId,
        'hyperneo-session-1',
        mockDb
      );

      expect(result).toEqual({ valid: true });
    });

    test('should return false when repair fails', async () => {
      const messages = [
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          message: {
            content: [{ type: 'tool_result', tool_use_id: 'unfindable' }],
          },
        }),
      ];
      writeFileSync(testSessionFile, messages.join('\n') + '\n', 'utf-8');

      const mockDb = {
        getSDKMessages: () => ({ messages: [], hasMore: false }),
      } as unknown as Database;

      const result = await validateAndRepairSDKSession(
        testWorkspacePath,
        testSdkSessionId,
        'hyperneo-session-1',
        mockDb
      );

      expect(result.valid).toBe(false);
      expect(result.repairError).toContain('Could not find tool_use message for unfindable');
    });
  });

  describe('archive and delete through the SDK', () => {
    let root: string;
    let workspace: string;
    let projectDir: string;
    let originalConfigDir: string | undefined;
    const own = 'aaaaaaaa-0000-4000-8000-000000000001';
    const other = 'bbbbbbbb-0000-4000-8000-000000000002';
    const kaiSessionId = 'cccccccc-0000-4000-8000-000000000003';
    const ownPath = () => join(projectDir, `${own}.jsonl`);
    const otherPath = () => join(projectDir, `${other}.jsonl`);
    const line = (sessionId: string, text: string) =>
      JSON.stringify({
        type: 'user',
        uuid: crypto.randomUUID(),
        sessionId,
        timestamp: new Date().toISOString(),
        message: { role: 'user', content: [{ type: 'text', text }] },
      });

    beforeEach(() => {
      root = realpathSync(process.env.TEST_SDK_SESSION_DIR!);
      originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
      process.env.CLAUDE_CONFIG_DIR = root;
      workspace = join(root, 'shared-workspace');
      mkdirSync(workspace, { recursive: true });
      projectDir = join(root, 'projects', workspace.replace(/[/.]/g, '-'));
      mkdirSync(projectDir, { recursive: true });
      writeFileSync(ownPath(), `${line(own, 'own transcript')}\n`);
      writeFileSync(
        otherPath(),
        `${line(other, `worker ${kaiSessionId} (${own}) opened a PR`)}\n${line(kaiSessionId, 'quoted')}\n`
      );
    });

    afterEach(() => {
      if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
    });

    test('archiving marks the session archived and leaves both transcripts byte-identical', async () => {
      const before = { own: readFileSync(ownPath()), other: readFileSync(otherPath()) };

      await archiveSDKSessions(workspace, [own]);

      expect(readFileSync(ownPath())).toEqual(before.own);
      expect(readFileSync(otherPath())).toEqual(before.other);
      expect(existsSync(join(projectDir, own, 'archived.json'))).toBe(true);
      expect(existsSync(join(projectDir, other, 'archived.json'))).toBe(false);
    });

    test('deleting removes only its own transcript', async () => {
      const before = readFileSync(otherPath());

      await deleteSDKSessions(workspace, [own]);

      expect(existsSync(ownPath())).toBe(false);
      expect(readFileSync(otherPath())).toEqual(before);
    });

    test('a transcript deleted during a provider change stays deleted', async () => {
      const assistant = (content: unknown) =>
        `${JSON.stringify({ type: 'assistant', uuid: crypto.randomUUID(), sessionId: own, message: { role: 'assistant', content } })}\n`;
      const long = assistant([{ type: 'text', text: 'x'.repeat(1_000_000) }]);
      writeFileSync(
        ownPath(),
        `${line(own, 'own transcript')}\n${assistant([{ type: 'thinking', thinking: 'old', signature: 's' }])}${long.repeat(60)}`
      );

      let rewriting = true;
      const rewrites = Promise.all(
        Array.from({ length: 10 }, () =>
          rewriteSessionFileForProviderSwitch(workspace, own, 'anthropic', 'glm')
        )
      ).finally(() => {
        rewriting = false;
      });
      let goneWhileRewriting = false;
      const deleting = deleteSDKSessions(workspace, [own]);
      while (rewriting) {
        goneWhileRewriting ||= !existsSync(ownPath());
        await new Promise((resolve) => setImmediate(resolve));
      }

      expect(await deleting).toBe(1);
      expect(goneWhileRewriting).toBe(false);
      expect((await rewrites)[0].stripped).toBe(true);
      expect(readdirSync(projectDir).filter((name) => name.startsWith(`${own}.jsonl`))).toEqual([]);
    });

    test('a provider change that starts while a transcript is being deleted leaves it deleted', async () => {
      const ids = Array.from(
        { length: 40 },
        (_, n) => `dddddddd-0000-4000-8000-${String(n).padStart(12, '0')}`
      );
      const assistant = (content: unknown) =>
        `${JSON.stringify({ type: 'assistant', uuid: crypto.randomUUID(), message: { role: 'assistant', content } })}\n`;
      const transcript =
        assistant([{ type: 'thinking', thinking: 'old', signature: 's' }]) +
        assistant([{ type: 'text', text: 'x'.repeat(1_000_000) }]).repeat(4);
      for (const id of ids) writeFileSync(join(projectDir, `${id}.jsonl`), transcript);

      await Promise.all(
        ids.flatMap((id) => [
          deleteSDKSessions(workspace, [id]),
          rewriteSessionFileForProviderSwitch(workspace, id, 'anthropic', 'glm'),
        ])
      );

      expect(ids.filter((id) => existsSync(join(projectDir, `${id}.jsonl`)))).toEqual([]);
    });

    test('a session without an SDK id touches no transcript', async () => {
      const before = { own: readFileSync(ownPath()), other: readFileSync(otherPath()) };

      await archiveSDKSessions(workspace, []);
      await deleteSDKSessions(workspace, []);

      expect(readFileSync(ownPath())).toEqual(before.own);
      expect(readFileSync(otherPath())).toEqual(before.other);
      expect(readdirSync(projectDir).sort()).toEqual([`${own}.jsonl`, `${other}.jsonl`].sort());
    });

    test('a missing transcript is not an error', async () => {
      await archiveSDKSessions(workspace, ['dddddddd-0000-4000-8000-000000000004']);
      await deleteSDKSessions(workspace, ['dddddddd-0000-4000-8000-000000000004']);

      expect(readdirSync(projectDir).sort()).toEqual([`${own}.jsonl`, `${other}.jsonl`].sort());
    });
  });

  describe('removeToolResultFromSessionFile', () => {
    test('should return false when SDK session file does not exist', async () => {
      const result = await removeToolResultFromSessionFile(
        testWorkspacePath,
        'nonexistent-sdk-session-id',
        'message-uuid-123'
      );

      expect(result).toBe(false);
    });

    test('should return false when sdkSessionId is not provided', async () => {
      const result = await removeToolResultFromSessionFile(
        testWorkspacePath,
        null,
        'message-uuid-123'
      );

      expect(result).toBe(false);
    });

    test('should return false when message UUID is not found in file', async () => {
      const messages = [
        JSON.stringify({
          type: 'user',
          uuid: 'other-uuid',
          message: {
            role: 'user',
            content: [{ type: 'text', text: 'Hello' }],
          },
        }),
      ];
      writeFileSync(testSessionFile, messages.join('\n') + '\n', 'utf-8');

      const result = await removeToolResultFromSessionFile(
        testWorkspacePath,
        testSdkSessionId,
        'nonexistent-message-uuid'
      );

      expect(result).toBe(false);
    });

    test('should return false when message has no tool_result blocks', async () => {
      const messages = [
        JSON.stringify({
          type: 'user',
          uuid: 'target-uuid',
          message: {
            role: 'user',
            content: [{ type: 'text', text: 'Hello' }],
          },
        }),
      ];
      writeFileSync(testSessionFile, messages.join('\n') + '\n', 'utf-8');

      const result = await removeToolResultFromSessionFile(
        testWorkspacePath,
        testSdkSessionId,
        'target-uuid'
      );

      expect(result).toBe(false);
    });

    test('should successfully remove tool_result content from message', async () => {
      const messages = [
        JSON.stringify({
          type: 'assistant',
          uuid: 'assistant-uuid',
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tool-123', name: 'Bash', input: { command: 'ls' } }],
          },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'user-uuid-with-result',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'tool-123',
                content: 'Very large output that we want to remove...',
              },
            ],
          },
        }),
      ];
      writeFileSync(testSessionFile, messages.join('\n') + '\n', 'utf-8');

      const result = await removeToolResultFromSessionFile(
        testWorkspacePath,
        testSdkSessionId,
        'user-uuid-with-result'
      );

      expect(result).toBe(true);

      const updatedContent = readFileSync(testSessionFile, 'utf-8');
      const lines = updatedContent.split('\n').filter((l) => l.trim());
      const userMessage = JSON.parse(lines[1]);

      expect(userMessage.message.content[0].content[0].type).toBe('text');
      expect(userMessage.message.content[0].content[0].text).toContain('Output removed by user');
    });

    test('edits no transcript when sdkSessionId is null', async () => {
      const kaiSessionId = 'findable-hyperneo-session-id-12345678';

      const messages = [
        JSON.stringify({
          type: 'user',
          uuid: 'target-message-uuid',
          sessionId: kaiSessionId,
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'tool-456',
                content: 'Large output to remove...',
              },
            ],
          },
        }),
      ];
      writeFileSync(testSessionFile, messages.join('\n') + '\n', 'utf-8');

      const result = await removeToolResultFromSessionFile(
        testWorkspacePath,
        null,
        'target-message-uuid'
      );

      expect(result).toBe(false);
    });

    test('should handle multiple tool_result blocks in same message', async () => {
      const messages = [
        JSON.stringify({
          type: 'user',
          uuid: 'multi-result-uuid',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'tool-1',
                content: 'First result output',
              },
              {
                type: 'tool_result',
                tool_use_id: 'tool-2',
                content: 'Second result output',
              },
            ],
          },
        }),
      ];
      writeFileSync(testSessionFile, messages.join('\n') + '\n', 'utf-8');

      const result = await removeToolResultFromSessionFile(
        testWorkspacePath,
        testSdkSessionId,
        'multi-result-uuid'
      );

      expect(result).toBe(true);

      const updatedContent = readFileSync(testSessionFile, 'utf-8');
      const lines = updatedContent.split('\n').filter((l) => l.trim());
      const userMessage = JSON.parse(lines[0]);

      expect(userMessage.message.content[0].content[0].text).toContain('Output removed by user');
      expect(userMessage.message.content[1].content[0].text).toContain('Output removed by user');
    });
  });

  describe('messageUuidExistsInSessionFile', () => {
    test('should return true when UUID exists in direct session file', async () => {
      const messages = [
        JSON.stringify({ type: 'user', uuid: 'message-uuid-1' }),
        JSON.stringify({ type: 'assistant', uuid: 'message-uuid-2' }),
      ];
      writeFileSync(testSessionFile, messages.join('\n') + '\n', 'utf-8');

      const exists = await messageUuidExistsInSessionFile(
        testWorkspacePath,
        testSdkSessionId,
        'message-uuid-2'
      );

      expect(exists).toBe(true);
    });

    test('should return false when UUID is absent from direct session file', async () => {
      writeFileSync(
        testSessionFile,
        JSON.stringify({ type: 'user', uuid: 'message-uuid-1' }) + '\n',
        'utf-8'
      );

      const exists = await messageUuidExistsInSessionFile(
        testWorkspacePath,
        testSdkSessionId,
        'missing-message-uuid'
      );

      expect(exists).toBe(false);
    });

    test('finds no transcript by HyperNeo session id when sdkSessionId is unavailable', async () => {
      writeFileSync(
        testSessionFile,
        [
          JSON.stringify({ type: 'system', sessionId: 'kai-session-fallback' }),
          JSON.stringify({ type: 'user', uuid: 'fallback-message-uuid' }),
        ].join('\n') + '\n',
        'utf-8'
      );

      const exists = await messageUuidExistsInSessionFile(
        testWorkspacePath,
        undefined,
        'fallback-message-uuid'
      );

      expect(exists).toBe(false);
    });
  });

  describe('truncateSessionFileAtMessage', () => {
    const testTruncateWorkspacePath = '/tmp/test-workspace-sdk-truncation';
    const testTruncateSdkSessionId = 'test-sdk-session-truncation';
    let testTruncateSessionDir: string;
    let testTruncateSessionFile: string;

    beforeEach(() => {
      const projectKey = testTruncateWorkspacePath.replace(/[/.]/g, '-');
      testTruncateSessionDir = join(process.env.TEST_SDK_SESSION_DIR!, 'projects', projectKey);
      mkdirSync(testTruncateSessionDir, { recursive: true });
      testTruncateSessionFile = join(testTruncateSessionDir, `${testTruncateSdkSessionId}.jsonl`);
    });

    afterEach(() => {
      if (existsSync(testTruncateSessionDir)) {
        try {
          rmSync(testTruncateSessionDir, { recursive: true, force: true });
        } catch {}
      }
    });

    test.each([
      ['before', true],
      ['cut', false],
      ['after', false],
    ])('checks resume point %s against only the retained prefix', async (uuid, expected) => {
      const rows = ['before', 'cut', 'after'].map((id) => JSON.stringify({ uuid: id }));
      writeFileSync(testTruncateSessionFile, rows.join('\n'));
      const result = await truncateSessionFileAtMessage(
        testTruncateWorkspacePath,
        testTruncateSdkSessionId,
        'cut',
        uuid
      );
      expect(result.canResume).toBe(expected);
    });

    test('should return {truncated: false, linesRemoved: 0} when file does not exist (no sdkSessionId)', async () => {
      const result = await truncateSessionFileAtMessage(
        '/nonexistent/workspace',
        null,
        'message-uuid-123'
      );

      expect(result.truncated).toBe(false);
      expect(result.linesRemoved).toBe(0);
    });

    test('should return {truncated: false, linesRemoved: 0} when file does not exist (nonexistent workspace)', async () => {
      const result = await truncateSessionFileAtMessage(
        '/nonexistent/workspace',
        'nonexistent-sdk-session',
        'message-uuid-123'
      );

      expect(result.truncated).toBe(false);
      expect(result.linesRemoved).toBe(0);
    });

    test('should return {truncated: false, linesRemoved: 0} when UUID is not found in file', async () => {
      const messages = [
        JSON.stringify({
          type: 'user',
          uuid: 'message-uuid-1',
          message: { role: 'user', content: [{ type: 'text', text: 'First message' }] },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'message-uuid-2',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Second message' }] },
        }),
      ];
      writeFileSync(testTruncateSessionFile, messages.join('\n') + '\n', 'utf-8');

      const result = await truncateSessionFileAtMessage(
        testTruncateWorkspacePath,
        testTruncateSdkSessionId,
        'nonexistent-uuid-999'
      );

      expect(result.truncated).toBe(false);
      expect(result.linesRemoved).toBe(0);

      const content = readFileSync(testTruncateSessionFile, 'utf-8');
      expect(content.split('\n').filter((l) => l.trim())).toHaveLength(2);
    });

    test('should truncate file at message with exact UUID format `"uuid":"<uuid>"`', async () => {
      const messages = [
        JSON.stringify({
          type: 'user',
          uuid: 'message-uuid-1',
          message: { role: 'user', content: [{ type: 'text', text: 'First message' }] },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'message-uuid-2',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Second message' }] },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'message-uuid-3',
          message: { role: 'user', content: [{ type: 'text', text: 'Third message' }] },
        }),
      ];
      writeFileSync(testTruncateSessionFile, messages.join('\n') + '\n', 'utf-8');

      const result = await truncateSessionFileAtMessage(
        testTruncateWorkspacePath,
        testTruncateSdkSessionId,
        'message-uuid-2'
      );

      expect(result.truncated).toBe(true);
      expect(result.linesRemoved).toBe(3);

      const content = readFileSync(testTruncateSessionFile, 'utf-8');
      const lines = content.split('\n').filter((l) => l.trim());
      expect(lines).toHaveLength(1);
      const msg = JSON.parse(lines[0]);
      expect(msg.uuid).toBe('message-uuid-1');
    });

    test('should truncate file at message with spaced UUID format `"uuid": "<uuid>"`', async () => {
      const messages = [
        JSON.stringify({ type: 'user', uuid: 'message-uuid-1', message: { role: 'user' } }).replace(
          '"uuid":"message-uuid-1"',
          '"uuid": "message-uuid-1"'
        ),
        JSON.stringify({
          type: 'assistant',
          uuid: 'message-uuid-2',
          message: { role: 'assistant' },
        }),
      ];
      writeFileSync(testTruncateSessionFile, messages.join('\n') + '\n', 'utf-8');

      const result = await truncateSessionFileAtMessage(
        testTruncateWorkspacePath,
        testTruncateSdkSessionId,
        'message-uuid-1'
      );

      expect(result.truncated).toBe(true);
      expect(result.linesRemoved).toBe(3);

      const content = readFileSync(testTruncateSessionFile, 'utf-8');
      expect(content).toBe('');
    });

    test('should fall back to loose UUID match when exact match fails', async () => {
      const messages = [
        JSON.stringify({ type: 'user', uuid: 'message-uuid-1' }),
        '{"type":"user","customField":"message-uuid-special","message":{}}',
      ];
      writeFileSync(testTruncateSessionFile, messages.join('\n') + '\n', 'utf-8');

      const result = await truncateSessionFileAtMessage(
        testTruncateWorkspacePath,
        testTruncateSdkSessionId,
        'message-uuid-special'
      );

      expect(result.truncated).toBe(true);
      expect(result.linesRemoved).toBe(2);

      const content = readFileSync(testTruncateSessionFile, 'utf-8');
      const lines = content.split('\n').filter((l) => l.trim());
      expect(lines).toHaveLength(1);
    });

    test('preserves multibyte text and CRLF before the checkpoint byte for byte', async () => {
      const prefix = '{"uuid":"first","text":"☕🌙"}\r\n';
      writeFileSync(testTruncateSessionFile, prefix + '{"uuid":"cut"}');
      const result = await truncateSessionFileAtMessage(
        testTruncateWorkspacePath,
        testTruncateSdkSessionId,
        'cut'
      );
      expect(result.truncated).toBe(true);
      expect(readFileSync(testTruncateSessionFile, 'utf8')).toBe(prefix);
    });

    test('should preserve all lines before the truncation point', async () => {
      const messages = [
        JSON.stringify({ type: 'user', uuid: 'msg-1', message: { content: 'First' } }),
        JSON.stringify({ type: 'assistant', uuid: 'msg-2', message: { content: 'Second' } }),
        JSON.stringify({ type: 'user', uuid: 'msg-3', message: { content: 'Third' } }),
        JSON.stringify({ type: 'assistant', uuid: 'msg-4', message: { content: 'Fourth' } }),
        JSON.stringify({ type: 'user', uuid: 'msg-5', message: { content: 'Fifth' } }),
      ];
      writeFileSync(testTruncateSessionFile, messages.join('\n') + '\n', 'utf-8');

      const result = await truncateSessionFileAtMessage(
        testTruncateWorkspacePath,
        testTruncateSdkSessionId,
        'msg-4'
      );

      expect(result.truncated).toBe(true);

      const content = readFileSync(testTruncateSessionFile, 'utf-8');
      const lines = content.split('\n').filter((l) => l.trim());
      expect(lines).toHaveLength(3);

      const uuids = lines.map((line) => JSON.parse(line).uuid);
      expect(uuids).toEqual(['msg-1', 'msg-2', 'msg-3']);
    });

    test('should result in empty file content when truncating at first message', async () => {
      const messages = [
        JSON.stringify({ type: 'user', uuid: 'first-msg', message: { content: 'First' } }),
        JSON.stringify({ type: 'assistant', uuid: 'second-msg', message: { content: 'Second' } }),
      ];
      writeFileSync(testTruncateSessionFile, messages.join('\n') + '\n', 'utf-8');

      const result = await truncateSessionFileAtMessage(
        testTruncateWorkspacePath,
        testTruncateSdkSessionId,
        'first-msg'
      );

      expect(result.truncated).toBe(true);
      expect(result.linesRemoved).toBe(3);

      const content = readFileSync(testTruncateSessionFile, 'utf-8');
      expect(content).toBe('');
    });

    test('should handle file with trailing empty lines correctly', async () => {
      const messages = [
        JSON.stringify({ type: 'user', uuid: 'msg-1', message: { content: 'First' } }),
        JSON.stringify({ type: 'assistant', uuid: 'msg-2', message: { content: 'Second' } }),
        JSON.stringify({ type: 'user', uuid: 'msg-3', message: { content: 'Third' } }),
      ];
      writeFileSync(testTruncateSessionFile, messages.join('\n') + '\n\n\n', 'utf-8');

      const result = await truncateSessionFileAtMessage(
        testTruncateWorkspacePath,
        testTruncateSdkSessionId,
        'msg-3'
      );

      expect(result.truncated).toBe(true);
      expect(result.linesRemoved).toBeGreaterThan(0);

      const content = readFileSync(testTruncateSessionFile, 'utf-8');
      const lines = content.split('\n').filter((l) => l.trim());
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[0]).uuid).toBe('msg-1');
      expect(JSON.parse(lines[1]).uuid).toBe('msg-2');
    });

    test('should return correct linesRemoved count', async () => {
      const messages = [
        JSON.stringify({ type: 'user', uuid: 'msg-1' }),
        JSON.stringify({ type: 'assistant', uuid: 'msg-2' }),
        JSON.stringify({ type: 'user', uuid: 'msg-3' }),
        JSON.stringify({ type: 'assistant', uuid: 'msg-4' }),
        JSON.stringify({ type: 'user', uuid: 'msg-5' }),
      ];
      writeFileSync(testTruncateSessionFile, messages.join('\n') + '\n', 'utf-8');

      const originalContent = readFileSync(testTruncateSessionFile, 'utf-8');
      const originalLines = originalContent.split('\n');

      const result = await truncateSessionFileAtMessage(
        testTruncateWorkspacePath,
        testTruncateSdkSessionId,
        'msg-3'
      );

      expect(result.truncated).toBe(true);
      expect(result.linesRemoved).toBe(originalLines.length - 2);

      const newContent = readFileSync(testTruncateSessionFile, 'utf-8');
      const newLines = newContent.split('\n').filter((l) => l.trim());
      expect(newLines).toHaveLength(2);
    });

    test.skip('should handle errors gracefully (read-only file scenario)', async () => {
      const messages = [
        JSON.stringify({ type: 'user', uuid: 'msg-1' }),
        JSON.stringify({ type: 'assistant', uuid: 'msg-2' }),
      ];
      writeFileSync(testTruncateSessionFile, messages.join('\n') + '\n', 'utf-8');

      try {
        const fs = require('node:fs');
        fs.chmodSync(testTruncateSessionFile, 0o444);

        const result = await truncateSessionFileAtMessage(
          testTruncateWorkspacePath,
          testTruncateSdkSessionId,
          'msg-2'
        );

        expect(result.truncated).toBe(false);
        expect(result.linesRemoved).toBe(0);
      } finally {
        try {
          const fs = require('node:fs');
          fs.chmodSync(testTruncateSessionFile, 0o644);
        } catch {}
      }
    });
  });

  describe('findSDKSessionFileGlobally', () => {
    test('should return null when projects directory does not exist', async () => {
      const result = await findSDKSessionFileGlobally('nonexistent-session-id');
      expect(result).toBeNull();
    });

    test('should return null when no project directory contains the session file', async () => {
      mkdirSync(join(process.env.TEST_SDK_SESSION_DIR!, 'projects', '-some-project'), {
        recursive: true,
      });
      const result = await findSDKSessionFileGlobally('session-not-here');
      expect(result).toBeNull();
    });

    test('should find a session file stored under a different workspace path', async () => {
      const workspaceA = '/tmp/workspace-a';
      const sessionId = 'resume-test-session-id';
      const projectKeyA = workspaceA.replace(/[/.]/g, '-');
      const projectDirA = join(process.env.TEST_SDK_SESSION_DIR!, 'projects', projectKeyA);
      mkdirSync(projectDirA, { recursive: true });
      const filePath = join(projectDirA, `${sessionId}.jsonl`);
      writeFileSync(filePath, JSON.stringify({ type: 'user', uuid: 'u1' }) + '\n', 'utf-8');

      const result = await findSDKSessionFileGlobally(sessionId);

      expect(result).toBe(filePath);
    });

    test('should return null for a non-existent session id', async () => {
      const projectDir = join(process.env.TEST_SDK_SESSION_DIR!, 'projects', '-tmp-workspace-c');
      mkdirSync(projectDir, { recursive: true });
      writeFileSync(join(projectDir, 'other-session.jsonl'), '{}', 'utf-8');

      const result = await findSDKSessionFileGlobally('completely-different-session-id');
      expect(result).toBeNull();
    });
  });

  describe('recoverSDKSessionFile', () => {
    const sessionId = 'migrate-test-session';
    const workspaceA = '/tmp/migrate-workspace-a';
    const workspaceB = '/tmp/migrate-workspace-b';

    test('should copy session file from source workspace to target workspace', async () => {
      const fileA = getSDKSessionFilePath(workspaceA, sessionId);
      mkdirSync(join(fileA, '..'), { recursive: true });
      writeFileSync(fileA, JSON.stringify({ type: 'user' }) + '\n', 'utf-8');

      const result = await recoverSDKSessionFile(workspaceB, sessionId, workspaceA);

      expect(result).toBe('recovered');

      const fileB = getSDKSessionFilePath(workspaceB, sessionId);
      expect(existsSync(fileB)).toBe(true);

      expect(existsSync(fileA)).toBe(true);

      const contentB = readFileSync(fileB, 'utf-8');
      expect(contentB).toContain('"type":"user"');
    });

    test('should return false when source file does not exist', async () => {
      const result = await recoverSDKSessionFile(workspaceB, sessionId, 'missing');
      expect(result).toBeNull();
    });

    test('should return true without copying when source and target resolve to same path', async () => {
      const fileA = getSDKSessionFilePath(workspaceA, sessionId);
      mkdirSync(join(fileA, '..'), { recursive: true });
      writeFileSync(fileA, '{}', 'utf-8');

      const result = await recoverSDKSessionFile(workspaceA, sessionId, workspaceA);
      expect(result).toBe('current');
    });

    test('concurrent recoveries publish one complete transcript and clean up staging files', async () => {
      const source = getSDKSessionFilePath(workspaceA, sessionId);
      const target = getSDKSessionFilePath(workspaceB, sessionId);
      mkdirSync(join(source, '..'), { recursive: true });
      const content = '{}\n'.repeat(10000);
      writeFileSync(source, content);
      await Promise.all(
        [1, 2].map(async () => {
          expect(await recoverSDKSessionFile(workspaceB, sessionId, workspaceA)).not.toBeNull();
          expect(readFileSync(target, 'utf8')).toBe(content);
        })
      );
      expect(readdirSync(join(target, '..'))).toEqual([`${sessionId}.jsonl`]);
    });

    test('should return true without error when target file already exists', async () => {
      const fileA = getSDKSessionFilePath(workspaceA, sessionId);
      const fileB = getSDKSessionFilePath(workspaceB, sessionId);
      mkdirSync(join(fileA, '..'), { recursive: true });
      mkdirSync(join(fileB, '..'), { recursive: true });
      writeFileSync(fileA, '{"type":"old"}', 'utf-8');
      writeFileSync(fileB, '{"type":"existing"}', 'utf-8');

      const result = await recoverSDKSessionFile(workspaceB, sessionId, workspaceA);
      expect(result).toBe('current');

      const content = readFileSync(fileB, 'utf-8');
      expect(content).toContain('"type":"existing"');
    });
  });
});
