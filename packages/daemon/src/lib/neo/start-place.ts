import { NEO_NON_CODING_FILES } from '@hyperneo/prompts';
import { DESKTOP_WORKER_TEMPLATE_KEY } from '../desktop/worker-profile.ts';
import type { NeoAsk, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { homedir } from 'node:os';
import { existsSync, mkdirSync } from 'node:fs';
import { isAbsolute, normalize } from 'node:path';
import { NeoMatterRepository } from '../../storage/repositories/neo-matter-repository.ts';
import { neoNamedFolderReads } from '../../storage/repositories/neo-named-folder-worker.ts';
import { NeoRepository } from '../../storage/repositories/neo-repository.ts';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import type { Database } from '../../storage/sqlite-compat.ts';
import { workerStartedIn } from '../../storage/repositories/work-started-sessions-worker.ts';
import { ensureStartFolder } from '../drivers/start-folder.ts';
import { reject, type WorkVerbDeps } from '../drivers/work-operations.ts';
import { neoUserFolder } from './folder.ts';

async function userNamedPath(
  db: Database,
  repo: NeoRepository,
  sessionId: string,
  folder: string
): Promise<boolean> {
  const conversation = repo.conversationId();
  return (
    !!conversation &&
    (await gatewayFor(db).call(neoNamedFolderReads, 'named', conversation, sessionId, folder))
  );
}

export type NeoStartPlacePolicy = (
  todo: NeoTodo | null,
  ask: NeoAsk | null,
  folder?: string
) => 'explicit' | 'shared-home' | { refused: string };

export function neoStartPlace(deps: {
  db: Database;
  machine: string;
  workspaceRoot?: string;
  policy: NeoStartPlacePolicy;
}): NonNullable<WorkVerbDeps['startPlace']> {
  return async (input, caller) => {
    const homeTarget =
      input.todoId &&
      input.place?.name === 'Home' &&
      !input.place.folder &&
      !input.place.spaceId &&
      !input.place.toolProject &&
      !input.place.codeIdentity &&
      !input.place.repoName &&
      !input.place.remotes;
    const pairedHome =
      homeTarget &&
      !input.place?.daemon &&
      caller.source === 'rpc' &&
      caller.device?.kind === 'daemon';
    if (pairedHome) input = { ...input, place: undefined };
    if (caller.role !== 'neo' && input.place) return { value: { ...input, place: input.place } };
    const store = new NeoMatterRepository(deps.db);
    const todo = input.todoId ? store.getTodo(input.todoId) : null;
    const candidate = todo ? store.getMatter(todo.askId) : null;
    const ask =
      candidate?.sessionId === caller.sessionId && candidate?.status === 'open' ? candidate : null;
    const repo = new NeoRepository(deps.db);
    const here = input.place && !input.place.daemon && input.place.machine === deps.machine;
    const decision =
      caller.planCheckAttempt || pairedHome
        ? 'shared-home'
        : deps.policy(todo, ask, here ? input.place?.folder : undefined);
    if (typeof decision === 'object') return { reason: reject('invalid_place', decision.refused) };
    const explicit = decision === 'explicit';
    if (explicit && input.place) return { value: { ...input, place: input.place } };
    const routing = todo?.named?.routing as
      | { automatic?: boolean; line?: { daemon?: string } }
      | undefined;
    if (
      homeTarget &&
      input.place?.daemon &&
      caller.source === 'internal' &&
      ask &&
      routing?.automatic &&
      routing.line?.daemon === input.place.daemon
    )
      return { value: { ...input, place: input.place } };
    const home = neoUserFolder(deps.workspaceRoot);
    const place =
      input.place ??
      (!explicit && (ask || pairedHome)
        ? { machine: deps.machine, folder: home, name: 'Home' }
        : null);
    if (!place)
      return {
        reason: reject(
          'invalid_place',
          'Choose an explicit place, or an open todo eligible for the shared home.'
        ),
      };
    const folder = place.folder;
    if (folder === homedir())
      return {
        reason: reject(
          'invalid_place',
          'Use the HyperNeo user folder, never the home root itself.'
        ),
      };
    const local = !place.daemon && place.machine === deps.machine;
    if (
      input.place &&
      (!local || folder !== home) &&
      !(local && folder && workerStartedIn(deps.db, deps.machine, folder)) &&
      (!caller.sessionId ||
        !(await userNamedPath(deps.db, repo, caller.sessionId, folder ?? place.name)))
    )
      return {
        reason: reject(
          'invalid_place',
          'A different place requires an exact path named by the user in chat. Omit place for the shared home; never invent a folder under home.'
        ),
      };
    if (folder && (!input.place || input.createFolder)) {
      if (!isAbsolute(folder) || normalize(folder) !== folder)
        return { reason: reject('invalid_place', `${folder} is not a plain absolute path.`) };
      if (!place.daemon && !local)
        return {
          reason: reject('invalid_place', `${place.name} is on ${place.machine}, not here.`),
        };
    }
    const prepareFolder =
      local && folder && (!input.place || input.createFolder)
        ? () => {
            if (folder !== home)
              return ensureStartFolder(folder, true, {
                folderExists: existsSync,
                makeFolder: (path) => {
                  mkdirSync(path);
                },
                homeDir: homedir(),
              });
            try {
              mkdirSync(folder, { recursive: true });
              return { value: folder };
            } catch (error) {
              return {
                reason: reject('invalid_place', `Could not create ${folder}: ${String(error)}`),
              };
            }
          }
        : undefined;
    const directStart =
      caller.source !== 'internal' ||
      !!caller.planCheckAttempt ||
      input.role === 'check' ||
      !input.todoId;
    return {
      value: {
        ...input,
        message:
          directStart &&
          !pairedHome &&
          !(caller.source === 'internal' && caller.workerTemplate === DESKTOP_WORKER_TEMPLATE_KEY)
            ? `${input.message}\n\n${NEO_NON_CODING_FILES}`
            : input.message,
        place,
        prepareFolder,
        inPlace: local && folder === home,
        createFolder: !input.place || input.createFolder,
      },
    };
  };
}
