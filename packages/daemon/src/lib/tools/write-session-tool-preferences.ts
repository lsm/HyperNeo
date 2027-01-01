import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../../storage/database.ts';
import {
  sessionToolPreferenceReads,
  type SessionToolPreferenceWrite,
} from '../../storage/repositories/session-tool-preference-read.ts';
import {
  changeSessionToolChoice,
  type SessionToolChoiceChangeResult,
} from './change-session-tool-choice.ts';

export type PreferenceDatabase = Pick<Database, 'gateway' | 'casSessionToolPreferences'>;
export type SessionToolPreferenceWriter = (
  id: string,
  request: SessionToolPreferenceWrite
) => Promise<SessionToolChoiceChangeResult & { deleted?: boolean }>;
function capture(id: string, request: SessionToolPreferenceWrite, db: PreferenceDatabase) {
  return db.gateway.call(sessionToolPreferenceReads, 'capture', id, request);
}
type Prepared = Extract<Awaited<ReturnType<typeof capture>>, { value: unknown }>['value'];
async function persist(prepared: Prepared, db: PreferenceDatabase) {
  const result = await changeSessionToolChoice(
    { sessionId: prepared.snapshot.id, changes: prepared.changes },
    {
      capture: () => prepared.snapshot,
      catalog: () => prepared.catalog,
      pinnedSlotVetoes: () => prepared.pinned,
      commit: (snapshot, patch) =>
        db.casSessionToolPreferences(
          snapshot,
          { ...patch, tools: prepared.toolsPatch },
          prepared.guards
        ),
    }
  );
  return result.ok ? { value: result } : { reason: result };
}
const write = (superpipe({})('write-session-tool-preferences') as PipelineAPI)
  .input(['id', 'request', 'db', 'committed'])
  .pipe(capture, ['id', 'request', 'db'], 'result:write')
  .pipe(persist, ['write', 'db'], 'result:write')
  .pipe(
    async (
      result: SessionToolChoiceChangeResult,
      id: string,
      committed: (id: string) => Promise<void>
    ) => {
      await committed(id).catch(() => {});
      return result;
    },
    ['write', 'id', 'committed'],
    'write'
  )
  .endAsync('write') as (
  id: string,
  request: SessionToolPreferenceWrite,
  db: PreferenceDatabase,
  committed: (id: string) => Promise<void>
) => ReturnType<SessionToolPreferenceWriter>;
export function createSessionToolPreferenceWriter(
  db: PreferenceDatabase,
  committed: (id: string) => Promise<void>
): SessionToolPreferenceWriter {
  return (id, request) => write(id, request, db, committed);
}
