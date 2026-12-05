import type { NeoQuestionSource } from '@hyperneo/shared/types/neo-ask';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { connectionManager } from '../lib/connection-manager.ts';
import { t } from '../lib/i18n/index.ts';
import { invokeOperation } from '../lib/operations.ts';
import { NeoSessionOpen } from './NeoCardParts.tsx';
import { neoSessionKind } from './work-driver.ts';

const FOLLOW_TIMEOUT_MS = 300_000;
type SessionRef = Pick<NeoQuestionSource, 'adapter' | 'daemon' | 'id'>;

function matchesSession(session: string | SessionRef, ref: SessionRef): boolean {
  return typeof session === 'string'
    ? !ref.daemon && (session === ref.id || session === `${ref.adapter}:${ref.id}`)
    : session.adapter === ref.adapter && session.id === ref.id && session.daemon === ref.daemon;
}

export function NeoPublicationSession({
  session,
  onOpen,
}: {
  session: string | SessionRef;
  onOpen: (link: string, label: string) => void;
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
  const [ready, setReady] = useState<{ link: string; label: string } | null>(null);
  useEffect(() => {
    let current = true;
    let unsubscribe: (() => void) | undefined;
    let unsubscribeConnection: (() => void) | undefined;
    let version = 0;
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
          const resolved = value && 'link' in value ? value : null;
          setSource(resolved);
          if (!resolved?.link || resolved.remoteControl !== undefined) setReady(null);
          if (resolved?.remoteControl === true) setRefusal(null);
        };
        unsubscribe = hub.onEvent<SessionRef>('neo.session.link.changed', (ref) => {
          if (matchesSession(target, ref)) void refresh();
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
  return (
    <NeoSessionOpen
      kind={source ? neoSessionKind(source.adapter, source.link) : null}
      label={t('question.openSessionTitle', {
        name: source?.name ?? id,
      })}
      disabled={!source?.link}
      busy={source === undefined || following}
      text={source?.remoteControl === false && !ready ? t('session.remoteControlOff') : undefined}
      title={
        refusal ??
        (ready
          ? t('session.followReady')
          : source !== undefined && !source?.link
            ? t('session.loadFailed')
            : undefined)
      }
      onOpen={() => {
        if (ready) {
          onOpen(ready.link, ready.label);
          return;
        }
        if (source?.remoteControl === true && source.link) {
          onOpen(source.link, source.label);
          return;
        }
        if (!source?.link || following) return;
        setFollowing(true);
        setRefusal(null);
        void connectionManager
          .getHub()
          .then((hub) =>
            invokeOperation<NeoQuestionSource | { ok: false; reason: string; detail?: string }>(
              hub,
              'neo.session.follow',
              { session: target },
              { timeout: FOLLOW_TIMEOUT_MS }
            )
          )
          .then((followed) => {
            if ('link' in followed && followed.link) {
              if (followed.link.startsWith('/session/')) onOpen(followed.link, followed.label);
              else setReady({ link: followed.link, label: followed.label });
            } else setRefusal(('detail' in followed && followed.detail) || t('session.loadFailed'));
          })
          .catch(() => setRefusal(t('session.loadFailed')))
          .finally(() => setFollowing(false));
      }}
    />
  );
}
