import { dirname, isAbsolute, normalize, relative, sep } from 'node:path';
import superpipe, { type PipelineAPI } from 'superpipe';
import { prepareWorkerOutputs } from '../work-cleanup/output-ownership.ts';
import { workerWorkLocationsBrief } from '../work-locations.ts';
import type { Rejected, StartRequest } from './types.ts';
import { reject } from './work-operations.ts';

export async function workerOpeningMessage(request: StartRequest, folder: string) {
  if (!request.todoId) return request.message;
  await prepareWorkerOutputs(folder, request.todoId);
  return `${workerWorkLocationsBrief(folder, request.todoId)}\n\n${request.message}`;
}

export interface StartFolderDeps {
  folderExists: (folder: string) => boolean | Promise<boolean>;
  makeFolder: (folder: string) => void | Promise<void>;
  homeDir: string;
}

const PROTECTED_HOME_FOLDERS = new Set(['Library', 'Applications']);

type StartFolderFound = { exists: boolean; parentExists: boolean };

async function readStartFolder(
  folder: string,
  deps: Pick<StartFolderDeps, 'folderExists'>
): Promise<StartFolderFound> {
  const exists = await deps.folderExists(folder);
  return { exists, parentExists: exists || (await deps.folderExists(dirname(folder))) };
}

export function requireStartFolder(
  folder: string,
  createFolder: boolean | undefined,
  found: StartFolderFound,
  deps: Pick<StartFolderDeps, 'homeDir'>
): { value: { folder: string; create: boolean } } | { reason: Rejected } {
  if (found.exists) return { value: { folder, create: false } };
  if (!createFolder)
    return {
      reason: reject(
        'invalid_place',
        `${folder} does not exist. To start a new project there, pass createFolder: true.`
      ),
    };
  const refused = creatableReason(folder, found, deps);
  return refused
    ? { reason: reject('invalid_place', refused) }
    : { value: { folder, create: true } };
}

function creatableReason(
  folder: string,
  found: StartFolderFound,
  deps: Pick<StartFolderDeps, 'homeDir'>
): string | null {
  if (!isAbsolute(folder) || normalize(folder) !== folder) {
    return `${folder} is not a plain absolute path.`;
  }
  const inHome = relative(deps.homeDir, folder);
  if (!inHome || inHome.startsWith('..') || isAbsolute(inHome)) {
    return `New folders can only be created inside ${deps.homeDir}.`;
  }
  const top = inHome.split(sep)[0];
  if (top.startsWith('.') || PROTECTED_HOME_FOLDERS.has(top)) {
    return `New folders cannot be created inside ${top}.`;
  }
  if (!found.parentExists) {
    return `${dirname(folder)} does not exist, so ${folder} was not created.`;
  }
  return null;
}

export async function createStartFolder(
  plan: { folder: string; create: boolean },
  deps: Pick<StartFolderDeps, 'makeFolder'>
): Promise<{ value: string } | { reason: Rejected }> {
  if (!plan.create) return { value: plan.folder };
  try {
    await deps.makeFolder(plan.folder);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return { reason: reject('invalid_place', `Could not create ${plan.folder}: ${why}`) };
  }
  return { value: plan.folder };
}

const runStartFolder = (superpipe({})('drivers-start-folder') as PipelineAPI)
  .input(['path', 'createFolder', 'deps'])
  .pipe(readStartFolder, ['path', 'deps'], 'found')
  .pipe(requireStartFolder, ['path', 'createFolder', 'found', 'deps'], 'result:folder')
  .pipe(createStartFolder, ['folder', 'deps'], 'result:folder')
  .endAsync('folder') as (
  path: string,
  createFolder: boolean | undefined,
  deps: StartFolderDeps
) => Promise<string | Rejected>;

export async function ensureStartFolder(
  folder: string,
  createFolder: boolean | undefined,
  deps: StartFolderDeps
): Promise<{ value: string } | { reason: Rejected }> {
  const result = await runStartFolder(folder, createFolder, deps);
  return typeof result === 'string' ? { value: result } : { reason: result };
}

export async function selectLocalStartFolder(
  request: Pick<StartRequest, 'place' | 'createFolder' | 'prepareFolder'>,
  deps: StartFolderDeps & { machine: string },
  noFolder: string,
  deferPreparation = false
): Promise<{ value: string } | { reason: Rejected }> {
  const { place } = request;
  if (place.location) {
    return {
      reason: reject(
        'invalid_place',
        `${place.name} has no folder; start work there through the adapter that lists it.`
      ),
    };
  }
  if (place.machine !== deps.machine) {
    return { reason: reject('invalid_place', `${place.name} is on ${place.machine}, not here.`) };
  }
  if (!place.folder) return { reason: reject('invalid_place', noFolder) };
  if (request.prepareFolder)
    return deferPreparation ? { value: place.folder } : request.prepareFolder();
  return ensureStartFolder(place.folder, request.createFolder, deps);
}
