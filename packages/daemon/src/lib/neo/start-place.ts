import { NEO_NON_CODING_FILES } from '@hyperneo/prompts';
import { DESKTOP_WORKER_TEMPLATE_KEY } from '../desktop/worker-profile.ts';
import type { NeoAsk, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { homedir } from 'node:os';
import { isAbsolute, normalize } from 'node:path';
import { NeoMatterRepository } from '../../storage/repositories/neo-matter-repository.ts';
import { neoNamedFolderReads } from '../../storage/repositories/neo-named-folder-worker.ts';
import { NeoRepository } from '../../storage/repositories/neo-repository.ts';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import type { Database } from '../../storage/sqlite-compat.ts';
import { workerStartedIn } from '../../storage/repositories/work-started-sessions-worker.ts';
import { FindWorkResultSchema, type RemoteDaemons } from '../drivers/find-operation.ts';
import type { Place, Rejected } from '../drivers/types.ts';
import { ensureStartFolder } from '../drivers/start-folder.ts';
import { reject, type WorkVerbDeps } from '../drivers/work-operations.ts';
import { neoUserFolder } from './folder.ts';
import { mkdir } from 'node:fs/promises';
import { fileExists } from '../drivers/file-presence.ts';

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

async function otherPlaceRefusal(place: Place, remote?: RemoteDaemons): Promise<Rejected | null> {
  const { daemon, folder, codeIdentity } = place;
  if (!remote || !daemon || !folder || place.location || !codeIdentity?.startsWith('git:'))
    return reject(
      'invalid_place',
      'A different place requires an exact path named by the user in chat. Omit place for the shared home; never invent a folder under home.'
    );
  if (!remote.list().some(({ daemonId }) => daemonId === daemon))
    return reject(
      'invalid_place',
      `Cannot confirm ${folder} because ${daemon} is not attached.`,
      true
    );
  const reply = await remote
    .invoke(daemon, 'work.find', { localOnly: true, folder, adapters: [] })
    .catch(() => null);
  const found = FindWorkResultSchema.safeParse(reply);
  if (!found.success || found.data.unreachable.length)
    return reject(
      'unreachable',
      `Could not confirm ${folder} on ${daemon}. Retry work.find on that daemon when it is available.`,
      true
    );
  const matches = found.data.places.some(
    ({ place: match }) =>
      !match.daemon &&
      match.machine === place.machine &&
      match.folder === folder &&
      match.codeIdentity === codeIdentity
  );
  return matches
    ? null
    : reject(
        'invalid_place',
        `No matching Git checkout at ${folder} on ${daemon}. Run work.find on that daemon and check the repository before retrying.`,
        true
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
  remote?: RemoteDaemons;
}): NonNullable<WorkVerbDeps['startPlace']> {
  return async (input, caller) => {
    const homeTarget =
      input.todoId &&
      input.place?.name === 'Home' &&
      !input.place.folder &&
      !input.place.location &&
      !input.place.toolProject &&
      !input.place.codeIdentity &&
      !input.place.repoName &&
      !input.place.remotes;
    const forwarded =
      caller.source === 'rpc' &&
      caller.device?.kind === 'daemon' &&
      input.place &&
      !input.place.daemon;
    const pairedHome = forwarded && homeTarget;
    if (pairedHome) input = { ...input, place: undefined };
    if (caller.role !== 'neo' && input.place && !forwarded)
      return { value: { ...input, place: input.place } };
    const store = new NeoMatterRepository(deps.db);
    const todo = !forwarded && input.todoId ? store.getTodo(input.todoId) : null;
    const candidate = todo ? store.getMatter(todo.askId) : null;
    const ask =
      candidate?.sessionId === caller.sessionId && candidate?.status === 'open' ? candidate : null;
    const repo = new NeoRepository(deps.db);
    const here = input.place && !input.place.daemon && input.place.machine === deps.machine;
    const decision =
      caller.planCheckAttempt || pairedHome
        ? 'shared-home'
        : deps.policy(todo, ask, forwarded || here ? input.place?.folder : undefined);
    if (typeof decision === 'object') return { reason: reject('invalid_place', decision.refused) };
    const explicit = (forwarded && !pairedHome) || decision === 'explicit';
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
    ) {
      const reason = await otherPlaceRefusal(
        place,
        input.createFolder || caller.planCheckAttempt ? undefined : deps.remote
      );
      if (reason) return { reason };
    }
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
        ? async () => {
            if (folder !== home)
              return ensureStartFolder(folder, true, {
                folderExists: fileExists,
                makeFolder: (path) => mkdir(path),
                homeDir: homedir(),
              });
            try {
              await mkdir(folder, { recursive: true });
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
