import { cursorWorkspaceFolder } from './cursor-desktop-path.ts';
import { Database } from './sqlite-compat.ts';
import { pathToFileURL } from 'node:url';
import type {
  CursorDesktopRead,
  CursorDesktopSession,
} from '../lib/drivers/cursor-desktop-discovery.ts';
import type { SDKMessageRepository } from './repositories/sdk-message-repository.ts';
import { registerSchemaExtension } from './schema/extensions.ts';
import { loadExtensionSchemas } from '../lib/space-module-loader.ts';
import { subscribeToStructuredLogs } from '../lib/logger.ts';
import {
  projectSDKStatusPage,
  sdkReadOperation,
  projectSDKStatusMessage,
  readSDKMessagePage,
  sdkReadLogMetadata,
  type CodexApprovalReview,
  type SDKReadResult,
  type SDKStatusReply,
  type SDKStatusRequest,
} from './sdk-status-reader.ts';

const worker = globalThis as unknown as {
  onmessage: (event: { data: SDKStatusRequest }) => void;
  postMessage(reply: SDKStatusReply): void;
};
let db: Database | null = null;
let repository: SDKMessageRepository | null = null;
let workerOperation = 'sdk-status';

function sdkReadDatabase(request: SDKStatusRequest): Database {
  if (!db) {
    db = new Database(request.dbPath, {
      readonly: true,
      queryObservability: request.queryObservability,
    });
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=5000');
  }
  return db;
}

function readIndexedOpenCodexIds(db: Database): string[] {
  return db
    .prepare<{ id: string }>(
      "SELECT id FROM work_sessions WHERE adapter = 'codex-desktop' AND archived = 0"
    )
    .all()
    .map(({ id }) => id);
}

async function readCodexApprovalReviews(statePath: string): Promise<CodexApprovalReview[]> {
  const { withCodexState } = await import('./codex-desktop-read.ts');
  return withCodexState(statePath, (db) => {
    const supportsReviewSource = db
      .prepare("SELECT 1 FROM pragma_table_info('threads') WHERE name = 'thread_source'")
      .get();
    if (!supportsReviewSource) return [];
    return db
      .prepare<CodexApprovalReview>(
        `SELECT id, rollout_path AS rolloutPath FROM threads
         WHERE thread_source = 'guardian_review' AND archived = 0`
      )
      .all();
  });
}

function readCursorDesktop({ statePath, query }: CursorDesktopRead, readonlyUri = false) {
  let app: Database | undefined;
  try {
    app = new Database(statePath, { readonly: true, readonlyUri });
    app.exec('PRAGMA busy_timeout = 500');
    const index = app
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'composerHeaders'")
      .get();
    if (!index) return [];
    const text = query.text?.toLowerCase() ?? '';
    const windows = process.platform === 'win32';
    const folderFilter = windows ? query.folder?.toLowerCase() : query.folder;
    const matches: CursorDesktopSession[] = [];
    const rows = app
      .prepare<CursorDesktopSession & { marshalled: number | null }>(`
      WITH headers AS (
        SELECT composerId AS id, isArchived AS archived, COALESCE(recency, 0) AS updatedAt,
               CASE WHEN json_valid(CAST(value AS TEXT)) THEN CAST(value AS TEXT) ELSE '{}' END AS header
          FROM composerHeaders
         WHERE NOT isSubagent AND (? OR NOT isArchived)
           AND composerId = COALESCE(?, composerId)
      ), sessions AS (
        SELECT id,
               COALESCE(NULLIF(trim(json_extract(header, '$.name')), ''), 'Untitled Cursor session') AS title,
               json_extract(header, '$.workspaceIdentifier.uri.path') AS folder,
               json_extract(header, '$.workspaceIdentifier.uri."$mid"') AS marshalled,
               updatedAt, archived
          FROM headers
         WHERE json_extract(header, '$.workspaceIdentifier.uri.scheme') = 'file'
           AND COALESCE(json_extract(header, '$.workspaceIdentifier.uri.authority'), '') = ''
      )
      SELECT id, title, folder, marshalled, updatedAt, archived FROM sessions
       WHERE typeof(id) = 'text' AND id <> '' AND typeof(folder) = 'text'
         AND instr(id, ?) = 1
       ORDER BY updatedAt DESC, id
    `)
      .iterate(Number(query.includeClosed), query.id ?? null, query.idPrefix ?? '');
    for (const { folder: path, marshalled, ...session } of rows) {
      if (matches.length >= query.limit) break;
      const folder = cursorWorkspaceFolder(path, marshalled === 1, windows);
      if (!folder || (folderFilter && (windows ? folder.toLowerCase() : folder) !== folderFilter))
        continue;
      if (
        text &&
        !session.title.toLowerCase().includes(text) &&
        !folder.toLowerCase().includes(text)
      )
        continue;
      matches.push({ ...session, folder });
    }
    return matches;
  } catch (error) {
    if (readonlyUri || !/unable to open database file|readonly database/.test(String(error)))
      throw error;
  } finally {
    app?.close();
  }
  const url = pathToFileURL(statePath);
  url.searchParams.set('immutable', '1');
  return readCursorDesktop({ statePath: url.href, query }, true);
}

subscribeToStructuredLogs((log) => {
  if (log.module === 'hyperneo:daemon:sqlite.query')
    worker.postMessage({
      log: { ...log, metadata: sdkReadLogMetadata(log.metadata, workerOperation) },
    });
});

worker.onmessage = async ({ data }) => {
  const { id, epoch, args } = data,
    started = performance.now(),
    queueMs = Date.now() - data.sentAt;
  workerOperation = sdkReadOperation(args);
  try {
    let result: SDKReadResult | null = null;
    if (!args) {
      db?.close();
      db = null;
      repository = null;
    } else if ('claudeRecords' in args) {
      const { readClaudeDesktopRecordFiles } = await import('./claude-desktop-read.ts');
      result = readClaudeDesktopRecordFiles(args.claudeRecords.sessionsDir);
    } else if ('copilotDesktop' in args) {
      const { readCopilotDesktop } = await import('./copilot-desktop-read.ts');
      result = readCopilotDesktop(args.copilotDesktop);
    } else if ('cursorDesktop' in args) {
      result = readCursorDesktop(args.cursorDesktop);
    } else if ('antigravityDesktop' in args) {
      const { readAntigravityDesktop } = await import('./antigravity-desktop-read.ts');
      result = readAntigravityDesktop(args.antigravityDesktop);
    } else if ('antigravitySteps' in args) {
      const { readAntigravitySteps } = await import('./antigravity-cli-steps-read.ts');
      result = readAntigravitySteps(args.antigravitySteps);
    } else if ('cursorStore' in args) {
      const { readCursorStore } = await import('./cursor-cli-store-read.ts');
      result = readCursorStore(args.cursorStore);
    } else if ('codexApprovalReviews' in args) {
      result = await readCodexApprovalReviews(args.codexApprovalReviews);
    } else if ('codexThreads' in args) {
      const { readCodexThreads } = await import('./codex-desktop-read.ts');
      result = readCodexThreads(args.codexThreads.statePath, args.codexThreads.ids);
    } else if ('codexSnapshot' in args) {
      const { readCompleteCodexSnapshot, readCodexSnapshot } = await import(
        './codex-desktop-read.ts'
      );
      const { statePath, includeClosed, idPrefix, fullTitles, mode } = args.codexSnapshot;
      result =
        mode === 'strict'
          ? await readCompleteCodexSnapshot(statePath, includeClosed, idPrefix, fullTitles)
          : readCodexSnapshot(statePath, includeClosed, idPrefix, fullTitles, {
              sessionSyncIds:
                mode === 'reconcile' ? readIndexedOpenCodexIds(sdkReadDatabase(data)) : undefined,
            });
    } else {
      const database = sdkReadDatabase(data);
      if ('cardQuery' in args) {
        const { searchNeoCards } = await import('./neo-card-search.ts');
        result = database.transaction(() =>
          searchNeoCards(
            (sql, bindings) => database.prepare(sql).all(...bindings),
            args.cardQuery.query,
            args.cardQuery.cursor,
            args.cardQuery.limit
          )
        )();
      } else if ('hyperneoTurnEnds' in args) {
        const { readHyperneoTurnEnds } = await import('./hyperneo-turn-ends-read.ts');
        result = database.transaction(() =>
          readHyperneoTurnEnds(
            database,
            args.hyperneoTurnEnds.sessionId,
            args.hyperneoTurnEnds.since
          )
        )();
      } else if ('hyperneoTurnFacts' in args) {
        const { readHyperneoTurnFacts } = await import('./hyperneo-turn-facts-read.ts');
        const { sessionId, cursor, limit } = args.hyperneoTurnFacts;
        result = database.transaction(() =>
          readHyperneoTurnFacts(database, sessionId, cursor, limit)
        )();
      } else if ('turnVectors' in args) {
        const { countPendingTurns, readPendingTurns } = await import('./turn-vectors.ts');
        const { model, dimensions, limit } = args.turnVectors;
        result = database.transaction(() =>
          limit === null
            ? countPendingTurns(database, model, dimensions)
            : readPendingTurns(database, model, dimensions, limit)
        )();
      } else if ('neoMessageStatus' in args) {
        const { readMessageFacts } = await import('../lib/neo/message-status.ts');
        result = database.transaction(() => readMessageFacts(database, args.neoMessageStatus))();
      } else if ('feed' in args) {
        const { readMessageFeed } = await import('./sdk-message-feed-read.ts');
        result = database.transaction(() => readMessageFeed(database, args))();
      } else {
        const { SDKMessageRepository } = await import('./repositories/sdk-message-repository.ts');
        const messages = (repository ??= new SDKMessageRepository(database));
        result = database.transaction(() => {
          if ('query' in args) {
            const semantic = args.semantic
              ? { model: args.semantic.model, vector: Float32Array.from(args.semantic.vector) }
              : undefined;
            return messages.searchWorkChats(args.query, args.limit, semantic, args.kinds);
          }
          if ('page' in args) return readSDKMessagePage(messages, args);
          return projectSDKStatusPage(
            messages.getUserMessagesByStatus(
              args.sessionId,
              args.status,
              args.limit,
              'asc',
              projectSDKStatusMessage
            ),
            args.status
          );
        })();
      }
    }
    worker.postMessage({
      id,
      epoch,
      result,
      finishedAt: Date.now(),
      workerMs: performance.now() - started,
      queueMs,
    });
  } catch (error) {
    worker.postMessage({
      id,
      epoch,
      error: error instanceof Error ? error.message : String(error),
      finishedAt: Date.now(),
      workerMs: performance.now() - started,
      queueMs,
    });
  }
};

for (const schema of await loadExtensionSchemas()) registerSchemaExtension(schema);
worker.postMessage({ ready: true });
