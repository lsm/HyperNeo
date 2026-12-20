import { mkdirSync } from 'node:fs';
import { mkdir, rename, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Session } from '@hyperneo/shared';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoRepository } from '../../storage/repositories/neo-repository.ts';
import type { WorkspaceHistoryRepository } from '../../storage/repositories/workspace-history-repository.ts';
import { neoDerivedId } from './derived-id.ts';
import { getDataDir, workerRoot } from '../data-dir.ts';

export const neoUserFolder = (workspaceRoot?: string) =>
  resolve(workspaceRoot ?? join(homedir(), 'HyperNeo'));

export function neoFolderPath(): string {
  if (process.env.HYPERNEO_DATA_DIR && !process.env.HYPERNEO_WORKER_ROOT)
    return join(process.env.HYPERNEO_DATA_DIR, 'Neo');
  return join(workerRoot(), 'Neo');
}

export type NeoFolderMoveDeps = {
  db: {
    getSession(id: string): (Pick<Session, 'id' | 'workspacePath'> | null) | undefined;
    updateSession(id: string, updates: Partial<Session>): Promise<unknown>;
  };
  bindingSessionId: string | undefined;
  homeConflictCardOpen: boolean;
  warn: (message: string, error?: unknown) => void;
  dataDir?: string;
  workerRootDir?: string;
};

export type NeoFolderDisk = { oldExists: boolean; newExists: boolean };
export type NeoFolderMove = 'move' | 'adopt' | 'keep';

export function planNeoFolderMove({ oldExists, newExists }: NeoFolderDisk): NeoFolderMove {
  if (oldExists && newExists) return 'keep';
  return oldExists ? 'move' : 'adopt';
}

export const moveNeoFolderDisk = (superpipe({})('neo.folder.move') as PipelineAPI)
  .input(['oldFolder', 'newFolder', 'plan', 'db', 'sessionId', 'warn'])
  .pipe(
    async (
      oldFolder: string,
      newFolder: string,
      plan: NeoFolderMove,
      warn: NeoFolderMoveDeps['warn']
    ): Promise<NeoFolderMove> => {
      if (plan !== 'move') return plan;
      try {
        await mkdir(dirname(newFolder), { recursive: true });
        await rename(oldFolder, newFolder);
        return 'adopt';
      } catch (error) {
        warn(
          `Neo folder could not move from ${oldFolder} to ${newFolder}; keeping ${oldFolder}`,
          error
        );
        return 'keep';
      }
    },
    ['oldFolder', 'newFolder', 'plan', 'warn'],
    'phase'
  )
  .pipe(
    async (
      phase: NeoFolderMove,
      plan: NeoFolderMove,
      oldFolder: string,
      newFolder: string,
      db: NeoFolderMoveDeps['db'],
      sessionId: string,
      warn: NeoFolderMoveDeps['warn']
    ): Promise<string> => {
      if (phase !== 'adopt') return oldFolder;
      try {
        await db.updateSession(sessionId, { workspacePath: newFolder });
        return newFolder;
      } catch (error) {
        warn(`Neo folder record could not move to ${newFolder}; keeping ${oldFolder}`, error);
        if (plan === 'move')
          await rename(newFolder, oldFolder).catch((renameError) =>
            warn(`Neo folder could not move back to ${oldFolder}`, renameError)
          );
        return oldFolder;
      }
    },
    ['phase', 'plan', 'oldFolder', 'newFolder', 'db', 'sessionId', 'warn'],
    'folder'
  )
  .endAsync('folder') as (
  oldFolder: string,
  newFolder: string,
  plan: NeoFolderMove,
  db: NeoFolderMoveDeps['db'],
  sessionId: string,
  warn: NeoFolderMoveDeps['warn']
) => Promise<string>;

export async function moveNeoFolder(deps: NeoFolderMoveDeps): Promise<void> {
  const oldFolder = join(deps.dataDir ?? getDataDir(), 'Neo');
  const newFolder =
    deps.workerRootDir === undefined ? neoFolderPath() : join(deps.workerRootDir, 'Neo');
  const sessionId = deps.bindingSessionId;
  if (
    newFolder === oldFolder ||
    !sessionId ||
    deps.db.getSession(sessionId)?.workspacePath !== oldFolder ||
    deps.homeConflictCardOpen
  )
    return;
  const disk: NeoFolderDisk = {
    oldExists: await stat(oldFolder).then(
      () => true,
      () => false
    ),
    newExists: await stat(newFolder).then(
      () => true,
      () => false
    ),
  };
  const plan = planNeoFolderMove(disk);
  if (plan === 'keep' && disk.oldExists && disk.newExists) {
    deps.warn(`Neo folder exists at both ${oldFolder} and ${newFolder}; keeping ${oldFolder}`);
    return;
  }
  await moveNeoFolderDisk(oldFolder, newFolder, plan, deps.db, sessionId, deps.warn);
}

export function neoFolder(): string {
  const folder = neoFolderPath();
  mkdirSync(folder, { recursive: true });
  return folder;
}

export function ensureNeoProject(
  history: Pick<WorkspaceHistoryRepository, 'get' | 'upsert'>,
  folder: () => string = neoFolder
): string {
  const path = folder();
  if (!history.get(path)) history.upsert(path);
  return path;
}

export function planNeoSessionFiling(
  sessions: readonly (Pick<Session, 'id' | 'workspacePath'> | null)[]
): string[] {
  return sessions.flatMap((session) => (session && !session.workspacePath ? [session.id] : []));
}

export async function fileNeoSessions(
  db: {
    getSession(
      id: string
    ): (Pick<Session, 'id' | 'workspacePath'> & Partial<Pick<Session, 'metadata'>>) | null;
    updateSession(id: string, updates: Partial<Session>): Promise<unknown>;
  },
  repo: Pick<NeoRepository, 'defaultBinding'> & Partial<Pick<NeoRepository, 'readConversationId'>>,
  folder: string
): Promise<void> {
  const root = repo.defaultBinding();
  const sessions = [root ? db.getSession(root.sessionId) : null];
  for (const id of planNeoSessionFiling(sessions))
    await db.updateSession(id, { workspacePath: folder });
  const conversationId = repo.readConversationId?.();
  const front = conversationId
    ? db.getSession(neoDerivedId(`front-session:${conversationId}`))
    : null;
  if (front?.metadata) {
    const neo = sessions[0];
    await db.updateSession(front.id, {
      title: 'Neo fast replies',
      metadata: {
        ...front.metadata,
        executionProjectPath: neo?.metadata?.executionProjectPath ?? neo?.workspacePath ?? folder,
      },
    });
  }
}
