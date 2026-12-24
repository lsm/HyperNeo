import type { NeoQuestionSource } from '@hyperneo/shared/types/neo-ask';
import { workerEngine, type WorkerIdentity } from '@hyperneo/shared/types/worker-identity';
import superpipe, { type PipelineAPI } from 'superpipe';
import { connectionManager } from '../lib/connection-manager.ts';
import { t } from '../lib/i18n/index.ts';
import { invokeOperation } from '../lib/operations.ts';
import { openNativeSessionLink } from '../lib/runtime-capabilities.ts';
import { toast } from '../lib/toast.ts';

export function isNativeSessionLink(link: string): boolean {
  return /^(codex|claude|ghapp):\/\//.test(link);
}

export function isRemoteSessionLink(link: string): boolean {
  return /^https?:\/\//i.test(link);
}

export function handoffNativeSessionLink(link: string): boolean {
  if (!isNativeSessionLink(link) && !isRemoteSessionLink(link)) return false;
  const handoff = openNativeSessionLink(link);
  if (!handoff) return false;
  void handoff.catch(() => toast.error(t('session.openExternalFailed')));
  return true;
}

export function otherMachine(source: Pick<NeoQuestionSource, 'daemon' | 'sameMachine'>) {
  return source.sameMachine ? null : (source.daemon ?? window.location.hostname);
}

type Session = Pick<WorkerIdentity, 'adapter' | 'id' | 'daemon'>;

export const noteOtherMachine = (superpipe({})('neo.session.other-machine') as PipelineAPI)
  .input(['link', 'session'])
  .pipe(
    (link: string, session: Session | null | undefined) =>
      session && isNativeSessionLink(link) ? { value: session } : { reason: undefined },
    ['link', 'session'],
    'result:session'
  )
  .pipe(
    (session: Session) =>
      connectionManager
        .getHub()
        .then((hub) =>
          invokeOperation<NeoQuestionSource | { ok: false }>(hub, 'neo.session.link', { session })
        )
        .catch(() => null),
    'session',
    'source'
  )
  .pipe(
    (session: Session, source: NeoQuestionSource | { ok: false } | null) => {
      const name = source && 'link' in source ? otherMachine(source) : session.daemon;
      if (name) toast.info(t('session.onOtherMachine', { name }));
    },
    ['session', 'source']
  )
  .endAsync() as (link: string, session: Session | null | undefined) => Promise<void>;

export function neoSessionLink(
  link: string | null | undefined,
  daemon: string | null | undefined
): string | null {
  if (!link || [...link].some((char) => char <= ' ' || char === '\\')) return null;
  if (isNativeSessionLink(link)) return link;
  return !daemon && /^\/(?!\/)/.test(link) ? link : null;
}

export const neoAppLabel = workerEngine;

export type NeoSessionKind = 'claude' | 'codex' | 'copilot' | 'hyperneo';

const adapterKinds: Record<string, NeoSessionKind> = {
  'claude-desktop': 'claude',
  'codex-desktop': 'codex',
  'copilot-cli': 'copilot',
  hyperneo: 'hyperneo',
  space: 'hyperneo',
};

export function neoSessionKind(
  adapter: string | null | undefined,
  link: string | null | undefined
): NeoSessionKind | null {
  if (adapter && adapterKinds[adapter]) return adapterKinds[adapter];
  if (!link) return null;
  if (/^claude:\/\//.test(link) || /^https:\/\/claude\.ai\//.test(link)) return 'claude';
  if (/^codex:\/\//.test(link)) return 'codex';
  if (/^ghapp:\/\//.test(link)) return 'copilot';
  if (/^\/session\//.test(link)) return 'hyperneo';
  return null;
}
