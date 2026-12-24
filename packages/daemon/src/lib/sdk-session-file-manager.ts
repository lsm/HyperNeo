import {
  archiveSession,
  deleteSession,
  getSessionInfo,
  unarchiveSession,
} from '@anthropic-ai/claude-agent-sdk';
import { generateUUID } from '@hyperneo/shared';
import { constants, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import {
  access,
  copyFile,
  link,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../storage/database.ts';
import { rewriteProviderOnlyBlocks, stripDisallowedBlockKeys } from './content-block-keys.ts';
import { Logger } from './logger.ts';

const logger = new Logger('SDKSessionFileManager');

function sdkProjectsDir(): string {
  return join(process.env.TEST_SDK_SESSION_DIR || join(homedir(), '.claude'), 'projects');
}

function projectDir(resolved: string): string {
  return join(sdkProjectsDir(), resolved.replace(/[/.]/g, '-'));
}

export function getSDKProjectDir(workspacePath: string): string {
  return projectDir(existsSync(workspacePath) ? realpathSync(workspacePath) : workspacePath);
}

export function getSDKSessionFilePath(workspacePath: string, sdkSessionId: string): string {
  return join(getSDKProjectDir(workspacePath), `${sdkSessionId}.jsonl`);
}

async function transcriptPath(workspace: string, id: string): Promise<string> {
  const resolved = await realpath(workspace).catch(() => workspace);
  return join(projectDir(resolved), `${id}.jsonl`);
}

function accessible(path: string) {
  return access(path).then(
    () => true,
    () => false
  );
}

export async function findSDKSessionFileGlobally(sdkSessionId: string): Promise<string | null> {
  const root = sdkProjectsDir();
  const projects = await readdir(root).catch(() => []);
  const batchSize = 32;
  for (let i = 0; i < projects.length; i += batchSize) {
    const paths = projects
      .slice(i, i + batchSize)
      .map((dir) => join(root, dir, `${sdkSessionId}.jsonl`));
    const found = (await Promise.all(paths.map(accessible))).indexOf(true);
    if (found >= 0) return paths[found];
  }
  return null;
}

async function copyTranscript(source: string, target: string): Promise<boolean> {
  try {
    await mkdir(dirname(target), { recursive: true });
    const temporary = `${target}.${generateUUID()}.tmp`;
    await copyFile(source, temporary, constants.COPYFILE_EXCL);
    try {
      await link(temporary, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error;
      await copyFile(temporary, target, constants.COPYFILE_EXCL);
    } finally {
      await unlink(temporary).catch(() => {});
    }
    logger.info(`Recovered SDK transcript from ${source} to ${target}`);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EEXIST' && accessible(target);
  }
}

export async function recoverSDKSessionFile(
  workspace: string,
  id: string,
  origin?: string
): Promise<'current' | 'recovered' | null> {
  const target = await transcriptPath(workspace, id);
  if (await accessible(target)) return 'current';
  if (origin && origin !== workspace) {
    const source = await transcriptPath(origin, id);
    if ((await accessible(source)) && (await copyTranscript(source, target))) return 'recovered';
  }
  const source = await findSDKSessionFileGlobally(id);
  return source && (await copyTranscript(source, target)) ? 'recovered' : null;
}

export async function removeToolResultFromSessionFile(
  workspacePath: string,
  sdkSessionId: string | null,
  messageUuid: string
): Promise<boolean> {
  if (!sdkSessionId) return false;
  const sessionFile = getSDKSessionFilePath(workspacePath, sdkSessionId);
  return editTranscript(sessionFile, () => removeToolResult(sessionFile, messageUuid));
}

function removeToolResult(sessionFile: string, messageUuid: string): boolean {
  try {
    if (!existsSync(sessionFile)) return false;

    const content = readFileSync(sessionFile, 'utf-8');
    const lines = content.split('\n').filter((line) => line.trim());

    let modified = false;
    const updatedLines = lines.map((line) => {
      const message = JSON.parse(line) as Record<string, unknown>;

      if (message.uuid === messageUuid) {
        if (
          message.type === 'user' &&
          message.message &&
          typeof message.message === 'object' &&
          'content' in message.message &&
          Array.isArray(message.message.content)
        ) {
          const messageContent = message.message as Record<string, unknown>;
          const contentArray = messageContent.content as unknown[];

          messageContent.content = contentArray.map((block: unknown) => {
            const blockObj = block as Record<string, unknown>;
            if (blockObj.type === 'tool_result') {
              modified = true;
              return {
                ...blockObj,
                content: [
                  {
                    type: 'text',
                    text: '⚠️ Output removed by user. Run again with filter to narrow down the message.',
                  },
                ],
              };
            }
            return block;
          });
        }
      }

      return JSON.stringify(message);
    });

    if (!modified) {
      return false;
    }

    rewriteSessionFile(sessionFile, `${updatedLines.join('\n')}\n`);

    return true;
  } catch {
    return false;
  }
}

export interface SDKSessionValidationResult {
  valid: boolean;
  orphanedToolResults: Array<{
    toolUseId: string;
    messageUuid: string;
    lineIndex: number;
  }>;
  errors: string[];
}

export interface SDKSessionRepairResult {
  success: boolean;
  backupPath: string | null;
  repairedCount: number;
  errors: string[];
}

interface SDKFileMessage {
  type: string;
  uuid?: string;
  parentUuid?: string;
  message?: {
    role?: string;
    content?: Array<{
      type: string;
      id?: string;
      tool_use_id?: string;
      [key: string]: unknown;
    }>;
    usage?: {
      input_tokens?: unknown;
      output_tokens?: unknown;
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface SDKSessionUsageSanitizationResult {
  success: boolean;
  filePath: string | null;
  sanitizedCount: number;
  errors: string[];
}

function isFiniteTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function sanitizeAssistantUsageInSDKSessionFile(
  workspacePath: string,
  sdkSessionId: string
): Promise<SDKSessionUsageSanitizationResult> {
  const sessionFile = getSDKSessionFilePath(workspacePath, sdkSessionId);
  return editTranscript(sessionFile, () => sanitizeAssistantUsage(sessionFile));
}

function sanitizeAssistantUsage(sessionFile: string): SDKSessionUsageSanitizationResult {
  const result: SDKSessionUsageSanitizationResult = {
    success: true,
    filePath: sessionFile,
    sanitizedCount: 0,
    errors: [],
  };

  if (!existsSync(sessionFile)) {
    result.filePath = null;
    return result;
  }

  try {
    const content = readFileSync(sessionFile, 'utf-8');
    const lines = content.split('\n');
    let changed = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;

      let message: SDKFileMessage;
      try {
        message = JSON.parse(line) as SDKFileMessage;
      } catch (parseError) {
        result.errors.push(`Failed to parse line ${i}: ${parseError}`);
        continue;
      }

      if (message.type !== 'assistant' || !message.message) continue;

      const existingUsage =
        message.message.usage && typeof message.message.usage === 'object'
          ? message.message.usage
          : {};
      const nextUsage = {
        ...existingUsage,
        input_tokens: isFiniteTokenCount(existingUsage.input_tokens)
          ? existingUsage.input_tokens
          : 0,
        output_tokens: isFiniteTokenCount(existingUsage.output_tokens)
          ? existingUsage.output_tokens
          : 0,
      };

      if (
        message.message.usage !== existingUsage ||
        nextUsage.input_tokens !== existingUsage.input_tokens ||
        nextUsage.output_tokens !== existingUsage.output_tokens
      ) {
        message.message.usage = nextUsage;
        lines[i] = JSON.stringify(message);
        result.sanitizedCount++;
        changed = true;
      }
    }

    if (changed) {
      rewriteSessionFile(sessionFile, lines.join('\n'));
    }
  } catch (error) {
    result.success = false;
    result.errors.push(`Sanitization error: ${error}`);
  }

  return result;
}

const TRANSCRIPT_CHUNK_BYTES = 8 * 1024 * 1024;
const VALIDATED_SESSION_FILES_MAX = 64;

interface ValidatedSessionFile {
  ino: number;
  offset: number;
  head: Buffer;
  tail: Buffer;
  lines: number;
  toolUseIds: Set<string>;
  pending: SDKSessionValidationResult['orphanedToolResults'];
}

const validatedSessionFiles = new Map<string, ValidatedSessionFile>();

const sessionFileRewrites = new Map<string, number>();
const transcriptEdits = new Map<string, Promise<void>>();

function editTranscript<T>(path: string, edit: () => T | Promise<T>): Promise<T> {
  const run = (transcriptEdits.get(path) ?? Promise.resolve()).then(edit);
  const settled = run
    .then(
      () => {},
      () => {}
    )
    .finally(() => {
      if (transcriptEdits.get(path) === settled) transcriptEdits.delete(path);
    });
  transcriptEdits.set(path, settled);
  return run;
}

function rewriteSessionFile(path: string, content: string): void {
  writeFileSync(path, content, 'utf-8');
  invalidateTranscript(path);
}

function invalidateTranscript(path: string): void {
  validatedSessionFiles.delete(path);
  sessionFileRewrites.set(path, (sessionFileRewrites.get(path) ?? 0) + 1);
}

function scanSessionLine(state: ValidatedSessionFile, line: string, errors: string[]): void {
  if (!line.trim()) return;
  const lineIndex = state.lines++;
  if (!line.includes('"tool_use"') && !line.includes('"tool_result"')) return;
  try {
    const message = JSON.parse(line) as SDKFileMessage;
    for (const block of message.message?.content ?? []) {
      if (message.type === 'assistant' && block.type === 'tool_use' && block.id)
        state.toolUseIds.add(block.id);
      if (message.type === 'user' && block.type === 'tool_result' && block.tool_use_id)
        state.pending.push({
          toolUseId: block.tool_use_id,
          messageUuid: message.uuid || 'unknown',
          lineIndex,
        });
    }
  } catch (parseError) {
    errors.push(`Failed to parse line ${lineIndex}: ${parseError}`);
  }
}

export async function validateSDKSessionFile(
  workspacePath: string,
  sdkSessionId: string
): Promise<SDKSessionValidationResult> {
  const sessionFile = await transcriptPath(workspacePath, sdkSessionId);
  return (
    (await validateTranscript(sessionFile)) ?? { valid: true, orphanedToolResults: [], errors: [] }
  );
}

async function validateTranscript(sessionFile: string): Promise<SDKSessionValidationResult | null> {
  await transcriptEdits.get(sessionFile);
  return scanTranscript(sessionFile);
}

async function scanTranscript(sessionFile: string): Promise<SDKSessionValidationResult | null> {
  const result: SDKSessionValidationResult = { valid: true, orphanedToolResults: [], errors: [] };
  const generation = sessionFileRewrites.get(sessionFile) ?? 0;
  let rewritten = false;
  let scanned: ValidatedSessionFile | null = null;
  try {
    const handle = await open(sessionFile, 'r').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      return null;
    });
    if (!handle) {
      validatedSessionFiles.delete(sessionFile);
      sessionFileRewrites.delete(sessionFile);
      return null;
    }
    try {
      const { ino, size } = await handle.stat();
      const known = validatedSessionFiles.get(sessionFile);
      validatedSessionFiles.delete(sessionFile);
      const head = Buffer.alloc(known ? known.head.length : 0);
      const tail = Buffer.alloc(known ? known.tail.length : 0);
      if (known && known.ino === ino && known.offset <= size) {
        await handle.read(head, 0, head.length, 0);
        await handle.read(tail, 0, tail.length, known.offset - tail.length);
      }
      const state: ValidatedSessionFile =
        known &&
        known.ino === ino &&
        known.offset <= size &&
        head.equals(known.head) &&
        tail.equals(known.tail)
          ? known
          : {
              ino,
              offset: 0,
              head: Buffer.alloc(0),
              tail: Buffer.alloc(0),
              lines: 0,
              toolUseIds: new Set(),
              pending: [],
            };
      let buffer = Buffer.alloc(Math.min(TRANSCRIPT_CHUNK_BYTES, Math.max(1, size - state.offset)));
      let partial = '';
      while (state.offset < size) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, state.offset);
        if (bytesRead === 0) break;
        const chunk = buffer.subarray(0, bytesRead);
        const end = chunk.lastIndexOf(0x0a);
        if (end < 0 && state.offset + bytesRead >= size) {
          partial = chunk.toString('utf8');
          break;
        }
        if (end < 0) {
          buffer = Buffer.alloc(buffer.length * 2);
          continue;
        }
        for (const line of chunk.subarray(0, end).toString('utf8').split('\n'))
          scanSessionLine(state, line, result.errors);
        state.offset += end + 1;
      }
      state.head = Buffer.alloc(Math.min(64, state.offset));
      await handle.read(state.head, 0, state.head.length, 0);
      state.tail = Buffer.alloc(Math.min(64, state.offset));
      await handle.read(state.tail, 0, state.tail.length, state.offset - state.tail.length);
      state.pending = state.pending.filter((ref) => !state.toolUseIds.has(ref.toolUseId));
      scanned = state;
      const view = partial
        ? { ...state, toolUseIds: new Set(state.toolUseIds), pending: [...state.pending] }
        : state;
      if (partial) scanSessionLine(view, partial, result.errors);
      result.orphanedToolResults = view.pending.filter(
        (ref) => !view.toolUseIds.has(ref.toolUseId)
      );
      result.valid = result.orphanedToolResults.length === 0;
    } finally {
      await handle.close();
    }
    rewritten = (sessionFileRewrites.get(sessionFile) ?? 0) !== generation;
    if (scanned && !rewritten) validatedSessionFiles.set(sessionFile, scanned);
    for (const stale of validatedSessionFiles.keys()) {
      if (validatedSessionFiles.size <= VALIDATED_SESSION_FILES_MAX) break;
      validatedSessionFiles.delete(stale);
    }
  } catch (error) {
    result.valid = false;
    result.errors.push(`Validation error: ${error}`);
  }
  if (rewritten) return validateTranscript(sessionFile);
  return result;
}

const BACKUPS_PER_SESSION = 2;

async function backupSDKSessionFile(sessionFilePath: string): Promise<string | null> {
  try {
    const backupDir = join(dirname(sessionFilePath), 'backups');
    await mkdir(backupDir, { recursive: true });

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const fileName = sessionFilePath.split('/').pop() || 'session.jsonl';
    const backupPath = join(backupDir, `${fileName}.backup.${timestamp}`);

    await copyFile(sessionFilePath, backupPath, constants.COPYFILE_FICLONE);
    const ownBackups = (await readdir(backupDir))
      .filter((name) => name.startsWith(`${fileName}.backup.`))
      .sort();
    for (const surplus of ownBackups.slice(0, -BACKUPS_PER_SESSION)) {
      await unlink(join(backupDir, surplus));
    }
    return backupPath;
  } catch {
    return null;
  }
}

function findRequestBlobToolUse(lines: string[], toolUseId: string): SDKFileMessage | null {
  for (const line of lines) {
    if (!line.includes('"api-request-blob"') || !line.includes(toolUseId)) continue;
    let blob: SDKFileMessage;
    try {
      blob = JSON.parse(line) as SDKFileMessage;
    } catch {
      continue;
    }
    const content = blob.message?.content;
    if (
      blob.type === 'api-request-blob' &&
      blob.message?.role === 'assistant' &&
      Array.isArray(content) &&
      content.some((block) => block.type === 'tool_use' && block.id === toolUseId)
    ) {
      return { type: 'assistant', uuid: generateUUID(), message: blob.message };
    }
  }
  return null;
}

function survivingParentUuid(
  lines: string[],
  lineIndex: number,
  parentUuid: string | undefined
): string | undefined {
  if (parentUuid && lines.some((line) => line.includes(`"uuid":"${parentUuid}"`))) {
    return parentUuid;
  }
  for (let i = lineIndex - 1; i >= 0; i--) {
    try {
      const line = JSON.parse(lines[i]) as SDKFileMessage;
      if (line.uuid && !line.isSidechain) return line.uuid;
    } catch {}
  }
  return undefined;
}

export function repairSDKSessionFile(
  workspacePath: string,
  sdkSessionId: string,
  kaiSessionId: string,
  db: Database
): Promise<SDKSessionRepairResult> {
  const sessionFile = getSDKSessionFilePath(workspacePath, sdkSessionId);
  return editTranscript(sessionFile, () =>
    repairTranscript(sessionFile, workspacePath, sdkSessionId, kaiSessionId, db)
  );
}

async function repairTranscript(
  sessionFile: string,
  workspacePath: string,
  sdkSessionId: string,
  kaiSessionId: string,
  db: Database
): Promise<SDKSessionRepairResult> {
  const result: SDKSessionRepairResult = {
    success: false,
    backupPath: null,
    repairedCount: 0,
    errors: [],
  };

  try {
    const validation = await scanTranscript(sessionFile);

    if (!validation || validation.valid) {
      result.success = true;
      return result;
    }

    if (validation.errors.length > 0) {
      result.errors.push(...validation.errors);
    }

    const content = readFileSync(sessionFile, 'utf-8');
    const lines = content.split('\n').filter((line) => line.trim());

    const insertions: Array<{ lineIndex: number; message: string }> = [];
    const recoveredToolUseIds = new Set<string>();
    const restoredTail = new Map<number, string>();

    for (const orphan of validation.orphanedToolResults) {
      if (recoveredToolUseIds.has(orphan.toolUseId)) {
        result.repairedCount++;
        continue;
      }
      const { messages: dbMessages } = db.getSDKMessages(kaiSessionId, 10000);

      let missingAssistantMsg: SDKFileMessage | null = null;
      let missingMsgTimestamp: string | null = null;

      for (const dbMsg of dbMessages) {
        const parsedMsg = dbMsg as unknown as SDKFileMessage & {
          timestamp?: number;
        };
        if (parsedMsg.type === 'assistant' && parsedMsg.message?.content) {
          for (const block of parsedMsg.message.content) {
            if (block.type === 'tool_use' && block.id === orphan.toolUseId) {
              missingAssistantMsg = parsedMsg;
              missingMsgTimestamp = parsedMsg.timestamp
                ? new Date(parsedMsg.timestamp).toISOString()
                : new Date().toISOString();
              break;
            }
          }
        }
        if (missingAssistantMsg) break;
      }

      missingAssistantMsg ??= findRequestBlobToolUse(lines, orphan.toolUseId);

      if (!missingAssistantMsg) {
        result.errors.push(
          `Could not find tool_use message for ${orphan.toolUseId} in HyperNeo DB or transcript`
        );
        continue;
      }

      for (const block of missingAssistantMsg.message?.content ?? []) {
        if (block.type === 'tool_use' && block.id) recoveredToolUseIds.add(block.id);
      }

      const orphanedLine = JSON.parse(lines[orphan.lineIndex]) as SDKFileMessage;

      const repairedMsg: SDKFileMessage = {
        parentUuid:
          restoredTail.get(orphan.lineIndex) ??
          survivingParentUuid(lines, orphan.lineIndex, orphanedLine.parentUuid),
        isSidechain: false,
        userType: 'external',
        cwd: orphanedLine.cwd || workspacePath,
        sessionId: sdkSessionId,
        version: orphanedLine.version || '2.1.1',
        gitBranch: orphanedLine.gitBranch,
        slug: orphanedLine.slug,
        message: missingAssistantMsg.message,
        requestId: `req_recovered_${missingAssistantMsg.uuid?.slice(0, 8) || 'unknown'}`,
        type: 'assistant',
        uuid: missingAssistantMsg.uuid,
        timestamp: missingMsgTimestamp || new Date().toISOString(),
      };

      insertions.push({
        lineIndex: orphan.lineIndex,
        message: JSON.stringify(repairedMsg),
      });

      if (missingAssistantMsg.uuid) {
        restoredTail.set(orphan.lineIndex, missingAssistantMsg.uuid);
        const updatedOrphan = {
          ...orphanedLine,
          parentUuid: missingAssistantMsg.uuid,
        };
        lines[orphan.lineIndex] = JSON.stringify(updatedOrphan);
      }

      result.repairedCount++;
    }

    if (
      result.repairedCount === 0 ||
      result.repairedCount !== validation.orphanedToolResults.length
    ) {
      return result;
    }

    result.backupPath = await backupSDKSessionFile(sessionFile);
    if (!result.backupPath) {
      result.errors.push('Failed to create backup - aborting repair');
      return result;
    }

    const ordered = insertions
      .map((insertion, order) => ({ ...insertion, order }))
      .sort((a, b) => b.lineIndex - a.lineIndex || b.order - a.order);
    for (const insertion of ordered) {
      lines.splice(insertion.lineIndex, 0, insertion.message);
    }

    rewriteSessionFile(sessionFile, `${lines.join('\n')}\n`);

    result.success = true;
  } catch (error) {
    result.errors.push(`Repair error: ${error}`);
  }

  return result;
}

export interface SDKTranscriptCheck {
  valid: boolean;
  repairError?: string;
}

const validatingSessionFiles = new Map<string, Promise<SDKTranscriptCheck>>();

export function validateAndRepairSDKSession(
  workspacePath: string,
  sdkSessionId: string,
  kaiSessionId: string,
  db: Database
): Promise<SDKTranscriptCheck> {
  const request = JSON.stringify([sdkProjectsDir(), workspacePath, sdkSessionId]);
  return shareValidation(request, async () => {
    const sessionFile = await transcriptPath(workspacePath, sdkSessionId);
    return shareValidation(sessionFile, () =>
      validateAndRepairSessionFile(sessionFile, workspacePath, sdkSessionId, kaiSessionId, db)
    );
  });
}

function shareValidation(key: string, validate: () => Promise<SDKTranscriptCheck>) {
  const running = validatingSessionFiles.get(key);
  if (running) return running;
  const run = validate().finally(() => validatingSessionFiles.delete(key));
  validatingSessionFiles.set(key, run);
  return run;
}

async function validateAndRepairSessionFile(
  sessionFile: string,
  workspacePath: string,
  sdkSessionId: string,
  kaiSessionId: string,
  db: Database
): Promise<SDKTranscriptCheck> {
  const validation = await validateTranscript(sessionFile);
  if (!validation) return { valid: false };

  if (validation.valid) {
    return { valid: true };
  }

  const repair = await repairSDKSessionFile(workspacePath, sdkSessionId, kaiSessionId, db);

  if (repair.success) {
    return { valid: true };
  }

  return { valid: false, repairError: repair.errors.join('; ') || 'repair failed' };
}

export async function archiveSDKSessions(
  workspacePath: string,
  sdkSessionIds: readonly string[]
): Promise<number> {
  let archived = 0;
  for (const id of sdkSessionIds)
    if (await ifSessionFound(() => archiveSession(id, { dir: workspacePath }))) archived++;
  return archived;
}

export async function withUnarchivedSDKSessions(
  workspacePath: string,
  sdkSessionIds: readonly string[],
  commit: () => Promise<boolean>
): Promise<boolean> {
  const restored: string[] = [];
  let committed = false;
  const options = { dir: workspacePath };
  try {
    for (const id of sdkSessionIds) {
      if (!(await getSessionInfo(id, options))?.archived) continue;
      if (await ifSessionFound(() => unarchiveSession(id, options))) restored.push(id);
    }
    committed = await commit();
    return committed;
  } finally {
    if (!committed) await archiveSDKSessions(workspacePath, restored);
  }
}

export async function deleteSDKSessions(
  workspacePath: string,
  sdkSessionIds: readonly string[]
): Promise<number> {
  let deleted = 0;
  for (const id of sdkSessionIds) {
    const filePath = getSDKSessionFilePath(workspacePath, id);
    await editTranscript(filePath, async () => {
      if (await ifSessionFound(() => deleteSession(id, { dir: workspacePath }))) deleted++;
      validatedSessionFiles.delete(filePath);
      sessionFileRewrites.delete(filePath);
    });
  }
  return deleted;
}

async function ifSessionFound(mutate: () => Promise<void>): Promise<boolean> {
  try {
    await mutate();
    return true;
  } catch (error) {
    if (error instanceof Error && /not found/i.test(error.message)) return false;
    throw error;
  }
}

type ReplayBlocks = NonNullable<NonNullable<SDKFileMessage['message']>['content']>;
const prepareProviderSwitchContent = (
  superpipe({})('prepare-provider-switch-content') as PipelineAPI
)
  .input(['blocks', 'role', 'previousProvider', 'targetProvider'])
  .pipe(
    (blocks: ReplayBlocks, role: string) =>
      role === 'assistant'
        ? blocks.filter((block) => block.type !== 'thinking').map(stripDisallowedBlockKeys)
        : blocks,
    ['blocks', 'role'],
    'replayBlocks'
  )
  .pipe(
    rewriteProviderOnlyBlocks,
    ['replayBlocks', 'previousProvider', 'targetProvider'],
    'prepared'
  )
  .end('prepared') as (
  blocks: ReplayBlocks,
  role: string,
  previousProvider: string,
  targetProvider: string
) => ReplayBlocks;

interface ProviderSwitchHistoryResult {
  stripped: boolean;
  thinkingBlocksRemoved: number;
  backupPath: string | null;
}

interface HistoryCleaner {
  cleanLine: (line: string) => string;
  removed: { thinkingBlocks: number };
}

interface TranscriptLines {
  pieces: Buffer[];
  cleanable: boolean;
}

const historyUnchanged = (): ProviderSwitchHistoryResult => ({
  stripped: false,
  thinkingBlocksRemoved: 0,
  backupPath: null,
});

const LATE_WRITE_GRACE_MS = 200;
const CLEANABLE_BLOCKS = ['"thinking"', '"tool_use"', '"mcp_tool_use"', '"mcp_tool_result"'];
const CLEANABLE_BLOCK_BYTES = Math.max(...CLEANABLE_BLOCKS.map((name) => name.length));

const namesCleanableBlock = (text: string | Buffer) =>
  CLEANABLE_BLOCKS.some((name) => text.includes(name));

function withPiece({ pieces, cleanable }: TranscriptLines, piece: Buffer): TranscriptLines {
  const seam = () =>
    Buffer.concat([
      pieces.at(-1)?.subarray(-CLEANABLE_BLOCK_BYTES) ?? Buffer.alloc(0),
      piece.subarray(0, CLEANABLE_BLOCK_BYTES),
    ]);
  return {
    pieces: [...pieces, piece],
    cleanable: cleanable || namesCleanableBlock(piece) || namesCleanableBlock(seam()),
  };
}

async function* transcriptLines(source: FileHandle): AsyncGenerator<TranscriptLines> {
  const none: TranscriptLines = { pieces: [], cleanable: false };
  let unfinished = none;
  while (true) {
    const buffer = Buffer.allocUnsafe(TRANSCRIPT_CHUNK_BYTES);
    const { bytesRead } = await source.read(buffer, 0, buffer.length, null);
    if (!bytesRead) break;
    let chunk = buffer.subarray(0, bytesRead);
    const firstEnd = chunk.indexOf(0x0a) + 1;
    if (unfinished.pieces.length && firstEnd) {
      yield withPiece(unfinished, chunk.subarray(0, firstEnd));
      unfinished = none;
      chunk = chunk.subarray(firstEnd);
    }
    const end = chunk.lastIndexOf(0x0a) + 1;
    if (end) yield withPiece(none, chunk.subarray(0, end));
    if (end < chunk.length) unfinished = withPiece(unfinished, chunk.subarray(end));
  }
  if (unfinished.pieces.length) yield unfinished;
}

function cleanPieces({ pieces, cleanable }: TranscriptLines, { cleanLine }: HistoryCleaner) {
  if (!cleanable) return pieces;
  const text = Buffer.concat(pieces).toString('utf8');
  const cleaned = text.split('\n').map(cleanLine).join('\n');
  return cleaned === text ? pieces : [Buffer.from(cleaned)];
}

async function rewriteTranscriptLines(
  sessionFile: string,
  cleaner: HistoryCleaner
): Promise<{ backupPath: string | null } | null> {
  const temporary = `${sessionFile}.${generateUUID()}.tmp`;
  const source = await open(sessionFile, 'r');
  let output = null as FileHandle | null;
  let backupPath: string | null = null;
  let offset = 0;
  const copyLines = async () => {
    for await (const lines of transcriptLines(source)) {
      const cleaned = cleanPieces(lines, cleaner);
      if (!output && cleaned !== lines.pieces) {
        backupPath = await backupSDKSessionFile(sessionFile);
        await copyFile(
          sessionFile,
          temporary,
          constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE
        );
        output = await open(temporary, 'a');
        await output.truncate(offset);
      }
      if (output) for (const piece of cleaned) await output.appendFile(piece);
      for (const piece of lines.pieces) offset += piece.length;
    }
  };
  try {
    await copyLines();
    if (output) {
      await rename(temporary, sessionFile);
      invalidateTranscript(sessionFile);
      await copyLines();
      await delay(LATE_WRITE_GRACE_MS);
      await copyLines();
    }
  } finally {
    await source.close();
    await output?.close();
    await unlink(temporary).catch(() => {});
  }
  return output && { backupPath };
}

export function rewriteSessionFileForProviderSwitch(
  workspacePath: string,
  sdkSessionId: string,
  previousProvider: string,
  targetProvider: string
): Promise<ProviderSwitchHistoryResult> {
  const sessionFile = getSDKSessionFilePath(workspacePath, sdkSessionId);
  if (previousProvider === targetProvider) return Promise.resolve(historyUnchanged());
  return editTranscript(sessionFile, async () => {
    if (!(await accessible(sessionFile))) return historyUnchanged();
    try {
      return await cleanTranscript(sessionFile, previousProvider, targetProvider);
    } catch (error) {
      logger.warn(`Could not clean ${sessionFile} for ${targetProvider}: ${error}`);
      return historyUnchanged();
    }
  });
}

function historyCleaner(previousProvider: string, targetProvider: string): HistoryCleaner {
  const removed = { thinkingBlocks: 0 };
  const cleanLine = (line: string) => {
    if (!namesCleanableBlock(line)) return line;
    try {
      const message = JSON.parse(line) as SDKFileMessage;
      const original = message.message?.content;
      if (
        !message.message ||
        !Array.isArray(original) ||
        (message.type !== 'assistant' && message.type !== 'user')
      )
        return line;
      const filtered = prepareProviderSwitchContent(
        original,
        message.type,
        previousProvider,
        targetProvider
      );
      if (
        filtered.length === original.length &&
        filtered.every((block, index) => block === original[index])
      )
        return line;
      removed.thinkingBlocks += original.length - filtered.length;
      message.message.content = filtered;
      return JSON.stringify(message);
    } catch {
      return line;
    }
  };
  return { cleanLine, removed };
}

const cleanTranscript = (superpipe({})('provider-switch-history') as PipelineAPI)
  .input(['sessionFile', 'previousProvider', 'targetProvider'])
  .pipe(historyCleaner, ['previousProvider', 'targetProvider'], 'cleaner')
  .pipe(rewriteTranscriptLines, ['sessionFile', 'cleaner'], 'rewritten')
  .pipe(
    (
      rewritten: { backupPath: string | null } | null,
      { removed }: HistoryCleaner
    ): ProviderSwitchHistoryResult =>
      rewritten
        ? { stripped: true, thinkingBlocksRemoved: removed.thinkingBlocks, ...rewritten }
        : historyUnchanged(),
    ['rewritten', 'cleaner'],
    'history'
  )
  .endAsync('history') as (
  sessionFile: string,
  previousProvider: string,
  targetProvider: string
) => Promise<ProviderSwitchHistoryResult>;

type TranscriptCut = { truncated: boolean; linesRemoved: number; canResume?: boolean };

const truncateTranscript = (superpipe({})('truncate-session-file-at-message') as PipelineAPI)
  .input(['workspace', 'id', 'checkpoint'])
  .pipe(transcriptPath, ['workspace', 'id'], 'filePath')
  .pipe(
    (filePath: string, checkpoint: { messageUuid: string; resumeUuid?: string }) =>
      editTranscript(filePath, () => trimCheckpoint(filePath, checkpoint)),
    ['filePath', 'checkpoint'],
    'cut'
  )
  .endAsync('cut') as (
  workspace: string,
  id: string,
  checkpoint: { messageUuid: string; resumeUuid?: string }
) => Promise<TranscriptCut>;

export async function truncateSessionFileAtMessage(
  workspacePath: string,
  sdkSessionId: string | null | undefined,
  messageUuid: string,
  resumeUuid?: string
): Promise<TranscriptCut> {
  if (!sdkSessionId) return { truncated: false, linesRemoved: 0 };
  try {
    return await truncateTranscript(workspacePath, sdkSessionId, { messageUuid, resumeUuid });
  } catch {
    return { truncated: false, linesRemoved: 0 };
  }
}

async function trimCheckpoint(
  filePath: string,
  { messageUuid, resumeUuid }: { messageUuid: string; resumeUuid?: string }
): Promise<TranscriptCut> {
  const handle = await open(filePath, 'r+');
  try {
    const before = await handle.stat();
    const content = await handle.readFile();
    const lines = content.toString('utf8').split('\n');
    const truncateIndex = checkpointLine(lines, messageUuid);
    if (truncateIndex === -1) {
      return { truncated: false, linesRemoved: 0 };
    }

    const keptLines = lines.slice(0, truncateIndex);
    const linesRemoved = lines.length - truncateIndex;

    let offset = 0;
    for (let i = 0; i < truncateIndex; i++) {
      offset = content.indexOf(10, offset) + 1;
    }
    const current = await stat(filePath);
    if (
      before.size !== content.length ||
      current.dev !== before.dev ||
      current.ino !== before.ino ||
      current.size !== before.size ||
      current.mtimeMs !== before.mtimeMs
    ) {
      return { truncated: false, linesRemoved: 0 };
    }
    await handle.truncate(offset);
    invalidateTranscript(filePath);
    return {
      truncated: true,
      linesRemoved,
      canResume: resumeUuid !== undefined && containsMessage(keptLines, resumeUuid),
    };
  } finally {
    await handle.close();
  }
}

export async function messageUuidExistsInSessionFile(
  workspacePath: string,
  sdkSessionId: string | null | undefined,
  messageUuid: string
): Promise<boolean> {
  if (!sdkSessionId) return false;
  try {
    const path = await transcriptPath(workspacePath, sdkSessionId);
    return containsMessage((await readFile(path, 'utf-8')).split('\n'), messageUuid);
  } catch {
    return false;
  }
}

function checkpointLine(lines: string[], messageUuid: string): number {
  const exact = lines.findIndex(
    (line) => line.includes(`"uuid":"${messageUuid}"`) || line.includes(`"uuid": "${messageUuid}"`)
  );
  return exact === -1 ? lines.findIndex((line) => line.includes(messageUuid)) : exact;
}

function containsMessage(lines: string[], uuid: string): boolean {
  for (const line of lines) {
    if (!line.trim()) {
      continue;
    }
    try {
      const parsed = JSON.parse(line) as { uuid?: unknown };
      if (typeof parsed.uuid === 'string') {
        if (parsed.uuid === uuid) return true;
        continue;
      }
    } catch {}

    for (const match of line.matchAll(/"uuid"\s*:\s*"([^"]+)"/g)) {
      if (match[1] === uuid) return true;
    }
  }
  return false;
}
