import type { MessageHub } from '@hyperneo/shared';
import type { NeoQuestionSource } from '@hyperneo/shared/types/neo-ask';
import superpipe, { type PipelineAPI } from 'superpipe';
import { connectionManager } from '../lib/connection-manager.ts';
import { t } from '../lib/i18n/index.ts';
import { invokeOperation } from '../lib/operations.ts';
import { toast } from '../lib/toast.ts';

const ARCHIVE_TIMEOUT_MS = 300_000;
type SessionRef = Pick<NeoQuestionSource, 'adapter' | 'daemon' | 'id'>;
type Archived = { ok: true } | { ok: false; reason: string; detail?: string };
type Outcome = { ok: boolean; text: string };

const resolveRef = (session: string | SessionRef, hub: MessageHub) =>
  typeof session === 'string'
    ? invokeOperation<NeoQuestionSource | { ok: false } | null>(hub, 'neo.session.link', {
        session,
      })
    : session;

const requireArchiveRef = (
  ref: SessionRef | { ok: false } | null
): { value: SessionRef } | { reason: Outcome } =>
  ref && 'adapter' in ref
    ? { value: ref }
    : { reason: { ok: false, text: t('chat.archiveFailed') } };

const presentArchive = (result: Archived, ref: SessionRef): Outcome =>
  result.ok
    ? { ok: true, text: t('chat.archived') }
    : {
        ok: false,
        text:
          result.reason === 'remote_control_on' && ref.daemon
            ? t('chat.archiveRemoteControlOn', { daemon: ref.daemon })
            : result.reason === 'live_todo'
              ? t('chat.archiveLiveTodo')
              : (result.detail ?? t('chat.archiveFailed')),
      };

const run = (superpipe({})('neo.chat.archive') as PipelineAPI)
  .input(['session'])
  .pipe(() => connectionManager.getHub(), 'session', 'hub')
  .pipe(resolveRef, ['session', 'hub'], 'found')
  .pipe(requireArchiveRef, 'found', 'result:outcome')
  .pipe(
    (ref: SessionRef, hub: MessageHub) =>
      invokeOperation<Archived>(
        hub,
        'neo.session.archive',
        {
          ref: { adapter: ref.adapter, id: ref.id, ...(ref.daemon ? { daemon: ref.daemon } : {}) },
        },
        { timeout: ARCHIVE_TIMEOUT_MS }
      ),
    ['outcome', 'hub'],
    'archived'
  )
  .pipe(presentArchive, ['archived', 'outcome'], 'outcome')
  .endAsync('outcome') as (session: string | SessionRef) => Promise<Outcome>;

export async function archiveChat(session: string | SessionRef): Promise<void> {
  const outcome = await run(session).catch(() => ({ ok: false, text: t('chat.archiveFailed') }));
  (outcome.ok ? toast.success : toast.error)(outcome.text);
}
