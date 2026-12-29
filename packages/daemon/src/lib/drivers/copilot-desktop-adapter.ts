import { basename, isAbsolute, join } from 'node:path';
import { lstat, mkdir } from 'node:fs/promises';
import superpipe, { type PipelineAPI } from 'superpipe';
import { createCopilotInputReader, readCopilotHistory } from './copilot-history.ts';
import { COPILOT_CLIENT } from './copilot-discovery.ts';
import {
  copilotObservations,
  readCopilotJournal,
  readCopilotTurnFacts,
} from './copilot-observations.ts';
import { fileExists } from './file-presence.ts';
import { skipLocatedQuery } from './hyperneo-adapter.ts';
import { reject } from './work-operations.ts';
import type { FindQuery, PlaceGroup, WorkAdapter, WorkSessionFact, WorkSummary } from './types.ts';
import { createCopilotDesktopControl } from './copilot-desktop-control.ts';

const DESKTOP_CONTROL =
  'Copilot Desktop exposes session links and history. Use the app to control Desktop-owned sessions.';

export function copilotDesktopStatePath(home: string) {
  return join(home, '.copilot', 'data.db');
}

export interface CopilotDesktopSession {
  id: string;
  workspaceId: string;
  title: string;
  project: string;
  folder: string;
  directory: string;
  updatedAt: string;
  running: number;
  interrupted: number;
  archived: number;
  model?: string | null;
  effort?: string | null;
}

export type CopilotDesktopRead = {
  statePath: string;
  id?: string;
  query: FindQuery;
};

type Read = (query: FindQuery, id?: string) => Promise<CopilotDesktopSession[]>;

function summarize(session: CopilotDesktopSession, machine: string): WorkSummary {
  return {
    ref: { adapter: COPILOT_CLIENT.id, id: session.id },
    copilotClient: 'desktop',
    title: session.title,
    place: { machine, folder: session.folder, name: session.project || basename(session.folder) },
    ...(isAbsolute(session.directory)
      ? { execution: { directory: session.directory, machine } }
      : {}),
    status: session.archived
      ? 'done'
      : session.running
        ? 'running'
        : session.interrupted
          ? 'stopped'
          : 'done',
    archived: Boolean(session.archived),
    lastActivityAt: Date.parse(session.updatedAt) || 0,
    link: `ghapp://sessions/${encodeURIComponent(session.workspaceId)}`,
    ...(session.model ? { model: session.model } : {}),
    ...(session.effort ? { effort: session.effort } : {}),
  };
}

function group(sessions: CopilotDesktopSession[], query: FindQuery, machine: string): PlaceGroup[] {
  const groups = new Map<string, PlaceGroup>();
  for (const session of sessions) {
    if (!isAbsolute(session.folder)) continue;
    const work = summarize(session, machine);
    let place = groups.get(session.folder);
    if (!place) {
      place = {
        place: work.place,
        lastActivityAt: work.lastActivityAt,
        openCount: 0,
        archivedCount: 0,
        adapters: [COPILOT_CLIENT.id],
        work: [],
      };
      groups.set(session.folder, place);
    }
    if (work.archived) place.archivedCount++;
    else place.openCount++;
    if (query.all || place.work.length < 20) place.work.push(work);
  }
  return [...groups.values()];
}

const find = (superpipe({})('copilot-desktop-find') as PipelineAPI)
  .input(['query', 'read', 'machine'])
  .pipe(skipLocatedQuery, 'query', 'result:groups')
  .pipe((query: FindQuery, read: Read) => read(query), ['query', 'read'], 'sessions')
  .pipe(group, ['sessions', 'query', 'machine'], 'groups')
  .endAsync('groups') as (query: FindQuery, read: Read, machine: string) => Promise<PlaceGroup[]>;

export function createCopilotDesktopAdapter(
  read: Read,
  machine: string,
  home: string,
  controlAvailable?: () => boolean,
  launcher?: string
): WorkAdapter {
  const canControl = () => !!launcher || controlAvailable?.();
  const readInput = createCopilotInputReader();
  const startupNotices = new Map<string, string>();
  type Projection = Awaited<ReturnType<typeof readCopilotJournal>>;
  type JournalActivity = { stamp: string; at: number; prompt: Projection['prompt'] };
  const journalActivity = new Map<string, JournalActivity>();
  const journalInputs = new Map<JournalActivity, Projection['inputs']>();
  const readJournal = async (file: string, id: string, withInputs = false) => {
    try {
      const info = await lstat(file);
      if (!info.isFile()) return;
      const stamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
      const previous = journalActivity.get(file);
      if (previous?.stamp === stamp) {
        const inputs = journalInputs.get(previous);
        if (!withInputs || inputs) return { ...previous, inputs };
      }
      const { prompt, inputs } = await readCopilotJournal(file, id, {}, () => false);
      const activity = { stamp, at: info.mtime.getTime(), prompt };
      if (journalActivity.get(file) === previous) {
        journalActivity.set(file, activity);
        journalInputs.set(activity, inputs);
        if (journalInputs.size > 64) journalInputs.delete(journalInputs.keys().next().value!);
      }
      return { ...activity, inputs };
    } catch {
      return;
    }
  };
  const journalPath = (id: string, session: CopilotDesktopSession | undefined) =>
    /^[\w-]+$/.test(id) && session?.id === id && isAbsolute(session.folder)
      ? join(home, '.copilot', 'session-state', id, 'events.jsonl')
      : null;
  const historyFile = async (id: string) => {
    if (!/^[\w-]+$/.test(id)) return null;
    const [session] = await read({ includeClosed: true, limit: 1 }, id);
    return journalPath(id, session);
  };
  const readableHistory = (id: string) => historyFile(id).catch(() => null);
  const control = createCopilotDesktopControl({
    machine,
    homeDir: home,
    launcher,
    folderExists: fileExists,
    makeFolder: (folder) => mkdir(folder),
    find: async (id) => (await read({ includeClosed: true, limit: 1 }, id))[0],
    summarize: (session) => summarize(session, machine),
    recordStartupNotice: (id, notice) => {
      startupNotices.set(id, notice);
      if (startupNotices.size > 1024) startupNotices.delete(startupNotices.keys().next().value!);
    },
    observedInput: async (id, inputId) => {
      const file = await readableHistory(id);
      return (
        file !== null &&
        (await readJournal(file, id, true))?.inputs?.[inputId]?.state === 'observed'
      );
    },
  });
  return {
    id: COPILOT_CLIENT.id,
    identity: { fixedProvider: 'github-copilot', configurable: true },
    get copilotClients(): NonNullable<WorkAdapter['copilotClients']> {
      return canControl() ? ['desktop'] : [];
    },
    get permissionModes() {
      return canControl() ? (['bypassPermissions', 'default'] as const) : undefined;
    },
    steerBehavior: 'best_effort',
    get capabilities(): WorkAdapter['capabilities'] {
      return canControl()
        ? [
            'find',
            'status',
            'turns',
            'start',
            'send',
            'steer',
            'queue',
            'withdraw',
            'stop',
            'compact',
            'rename',
            'archive',
          ]
        : ['find', 'status', 'turns'];
    },
    get unsupportedCapabilities() {
      return canControl()
        ? {}
        : {
            start: DESKTOP_CONTROL,
            send: DESKTOP_CONTROL,
            steer: DESKTOP_CONTROL,
            queue: DESKTOP_CONTROL,
            withdraw: DESKTOP_CONTROL,
            stop: DESKTOP_CONTROL,
            rename: DESKTOP_CONTROL,
            archive: DESKTOP_CONTROL,
          };
    },
    ...control,
    start: (request, context) =>
      request.copilotClient === 'cli'
        ? Promise.resolve(
            reject('unreachable', 'Copilot CLI is unavailable on this machine.', true)
          )
        : control.start(request, context),
    find: (query) => find(query, read, machine),
    async sessions() {
      const sessions = await read({
        all: true,
        includeClosed: true,
        limit: Number.MAX_SAFE_INTEGER,
      });
      const rows: WorkSessionFact[] = [];
      for (const session of sessions) {
        if (!isAbsolute(session.folder)) continue;
        const { title, status, archived, lastActivityAt } = summarize(session, machine);
        const file = !archived && status !== 'stopped' && journalPath(session.id, session);
        const journal = file ? await readJournal(file, session.id) : undefined;
        rows.push({
          id: session.id,
          name: title,
          status: journal?.prompt ? 'needs_you' : status,
          archived,
          lastActivityAt: Math.max(lastActivityAt, journal?.at ?? 0),
        });
      }
      return rows;
    },
    async readTurns(id, around, before, after, cursor) {
      const file = await readableHistory(id);
      return file ? readCopilotHistory(file, id, around, before, after, cursor) : null;
    },
    async readInput(id, marker) {
      const file = await readableHistory(id);
      return file ? readInput(file, id, marker) : null;
    },
    async turns(ref, cursor, limit) {
      const file = await historyFile(ref.id);
      return file
        ? readCopilotTurnFacts(file, ref.id, cursor, limit)
        : reject('not_found', 'Copilot Desktop session not found.');
    },
    async status(ref, since, receipt) {
      const [session] = await read({ includeClosed: true, limit: 1 }, ref.id);
      if (!session || !isAbsolute(session.folder))
        return reject('not_found', 'Copilot Desktop session not found.');
      const value = summarize(session, machine);
      const startupNotice = startupNotices.get(ref.id);
      if (receipt && receipt.executionId !== ref.id)
        return reject('not_found', 'Receipt belongs to another Copilot session.');
      const file = journalPath(ref.id, session);
      const journal = file
        ? await readJournal(file, ref.id, !!receipt || since !== undefined)
        : undefined;
      const input = receipt && journal?.inputs?.[receipt.inputId];
      const prompt = !value.archived && value.status !== 'stopped' && journal?.prompt;
      return {
        ok: true,
        value: {
          ...value,
          ...(startupNotice && { startupNotice }),
          ...(prompt ? { ...prompt, status: 'needs_you' as const } : {}),
          ...(journal?.inputs && since !== undefined
            ? copilotObservations(journal.inputs, since, receipt?.inputId)
            : {}),
          ...(receipt
            ? {
                inputEvidence:
                  input?.state === 'observed'
                    ? {
                        receipt,
                        state: 'observed',
                        exchange: [],
                        exchangeCut: true,
                        replyReport: input.replyReport,
                        replyAvailability: input.replyAvailability,
                      }
                    : { receipt, state: 'unavailable' },
              }
            : {}),
          ...(input?.replyReport ? { lastReply: input.replyReport } : {}),
        },
      };
    },
  };
}
