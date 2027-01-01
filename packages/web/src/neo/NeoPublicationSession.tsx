import type { NeoQuestionSource } from '@hyperneo/shared/types/neo-ask';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { connectionManager } from '../lib/connection-manager.ts';
import { t } from '../lib/i18n/index.ts';
import { invokeOperation } from '../lib/operations.ts';
import { hasNativeSessionLinkOpener } from '../lib/runtime-capabilities.ts';
import { NeoSessionOpen } from './NeoCardParts.tsx';
import {
  openCheckedClaudeSession,
  openInClaudeDesktop,
  opensInClaudeDesktop,
} from './open-claude-session.ts';
import { isNativeSessionLink, neoSessionKind, otherMachine } from './work-driver.ts';

const FOLLOW_TIMEOUT_MS = 60_000;
type SessionRef = Pick<NeoQuestionSource, 'adapter' | 'daemon' | 'id'>;

function matchesSession(session: string | SessionRef, ref: SessionRef): boolean {
  return typeof session === 'string'
    ? !ref.daemon && (session === ref.id || session === `${ref.adapter}:${ref.id}`)
    : session.adapter === ref.adapter && session.id === ref.id && session.daemon === ref.daemon;
}

export function NeoPublicationSession({
  session,
  onOpen,
  label,
}: {
  session: string | SessionRef;
  onOpen: (link: string, label: string) => void;
  label?: string;
}) {
  const id = typeof session === 'string' ? session : session.id;
  const adapter = typeof session === 'string' ? undefined : session.adapter;
  const daemon = typeof session === 'string' ? undefined : session.daemon;
  const target = useMemo(
    () => (adapter === undefined ? id : { adapter, id, ...(daemon ? { daemon } : {}) }),
    [adapter, id, daemon]
  );
  const [source, setSource] = useState<NeoQuestionSource | null>();
  const [following, setFollowing] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [appMissed, setAppMissed] = useState(false);
  const [ready, setReady] = useState<{ link: string; label: string } | null>(null);
  useEffect(() => {
    let current = true;
    let unsubscribe: (() => void) | undefined;
    let unsubscribeConnection: (() => void) | undefined;
    let version = 0;
    let resolvedSource: NeoQuestionSource | null = null;
    void connectionManager
      .getHub()
      .then((hub) => {
        if (!current) return;
        const refresh = async () => {
          const read = ++version;
          const value = await invokeOperation<
            NeoQuestionSource | null | { ok: false; reason: string }
          >(hub, 'neo.session.link', { session: target }).catch(() => null);
          if (!current || read !== version) return;
          const next = value && 'link' in value ? value : null;
          if (
            next?.remoteControl === 'on' ||
            next?.remoteControlDetail ||
            next?.remoteControl !== resolvedSource?.remoteControl
          )
            setRefusal(null);
          resolvedSource = next;
          setSource(resolvedSource);
          if (!resolvedSource?.link || resolvedSource.remoteControl !== undefined) setReady(null);
        };
        unsubscribe = hub.onEvent<SessionRef>('neo.session.link.changed', (ref) => {
          if (
            matchesSession(target, ref) ||
            (resolvedSource && matchesSession(resolvedSource, ref))
          )
            void refresh();
        });
        unsubscribeConnection = hub.onConnection((state) => {
          if (state === 'connected') void refresh();
        });
        return refresh();
      })
      .catch(() => {
        if (current) setSource(null);
      });
    return () => {
      current = false;
      unsubscribe?.();
      unsubscribeConnection?.();
    };
  }, [target]);
  const desktop = source?.adapter === 'claude-desktop';
  const local = !!source?.sameMachine && opensInClaudeDesktop();
  const state = local ? undefined : source?.remoteControl;
  const canOpen = desktop || !!source?.link;
  const detail =
    refusal ??
    (local ? undefined : source?.remoteControlDetail) ??
    (source !== undefined && !canOpen ? t('session.loadFailed') : undefined);
  const follow = async () =>
    invokeOperation<NeoQuestionSource | { ok: false; reason: string; detail?: string }>(
      await connectionManager.getHub(),
      'neo.session.follow',
      { session: target },
      { timeout: FOLLOW_TIMEOUT_MS }
    );
  const open = (
    <NeoSessionOpen
      kind={neoSessionKind(source?.adapter ?? adapter, source?.link)}
      label={label ?? t('question.openSessionTitle', { name: source?.name ?? id })}
      disabled={!canOpen || following}
      busy={source === undefined || following}
      text={
        state === 'off'
          ? t('session.remoteControlOff')
          : state === 'connecting'
            ? t('session.remoteControlConnecting')
            : undefined
      }
      title={detail ?? (ready ? t('session.followReady') : undefined)}
      onOpen={() => {
        if (ready) {
          onOpen(ready.link, ready.label);
          return;
        }
        if (!canOpen || following) return;
        if (!desktop && local && source.link && isNativeSessionLink(source.link)) {
          onOpen(source.link, source.label);
          return;
        }
        if (!desktop || !local || hasNativeSessionLinkOpener()) setFollowing(true);
        setRefusal(null);
        if (desktop) {
          void (async () => {
            if (local) {
              const handoff = await openInClaudeDesktop(source.id);
              if (handoff !== 'missing') {
                if (handoff === 'failed') setRefusal(t('session.claudeAppMissing'));
                return;
              }
            }
            const result = await openCheckedClaudeSession(follow, local || appMissed);
            const state = result.state;
            if (result.appMissed) {
              setAppMissed(true);
              setRefusal(t('session.claudeAppUnopened'));
            } else if (state === 'unavailable' || (state === 'on' && !result.opened))
              setRefusal(result.detail ?? t('session.loadFailed'));
            if (state !== 'unavailable')
              setSource(
                (current) =>
                  current && {
                    ...current,
                    link: null,
                    remoteControl: state,
                    remoteControlDetail: undefined,
                  }
              );
          })().finally(() => setFollowing(false));
          return;
        }
        void follow()
          .then((followed) => {
            if ('link' in followed && followed.link) {
              if (followed.link.startsWith('/session/')) onOpen(followed.link, followed.label);
              else {
                setReady({ link: followed.link, label: followed.label });
                const machine = source && otherMachine(source);
                if (machine && isNativeSessionLink(followed.link))
                  setRefusal(t('session.onOtherMachine', { name: machine }));
              }
            } else setRefusal(('detail' in followed && followed.detail) || t('session.loadFailed'));
          })
          .catch(() => setRefusal(t('session.loadFailed')))
          .finally(() => setFollowing(false));
      }}
    />
  );
  return detail || state === 'refused' ? (
    <span class="inline-flex flex-col items-end gap-1">
      {open}
      <span role="status" class="max-w-40 text-right text-xs text-fg-muted">
        {detail ?? t('session.remoteControlRefused')}
      </span>
    </span>
  ) : (
    open
  );
}
