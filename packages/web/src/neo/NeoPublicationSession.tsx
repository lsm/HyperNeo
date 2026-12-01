import type { NeoQuestionSource } from '@hyperneo/shared/types/neo-ask';
import { useEffect, useState } from 'preact/hooks';
import { connectionManager } from '../lib/connection-manager.ts';
import { t } from '../lib/i18n/index.ts';
import { invokeOperation } from '../lib/operations.ts';
import { NeoSessionOpen } from './NeoCardParts.tsx';
import { neoSessionKind } from './work-driver.ts';

const FOLLOW_TIMEOUT_MS = 300_000;

export function NeoPublicationSession({
  session,
  onOpen,
}: {
  session: string;
  onOpen: (link: string, label: string) => void;
}) {
  const [source, setSource] = useState<NeoQuestionSource | null>();
  const [following, setFollowing] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [ready, setReady] = useState<{ link: string; label: string } | null>(null);
  useEffect(() => {
    let current = true;
    void connectionManager
      .getHub()
      .then((hub) =>
        invokeOperation<NeoQuestionSource | null | { ok: false; reason: string }>(
          hub,
          'neo.session.link',
          { session }
        )
      )
      .then((value) => {
        if (current) setSource(value && 'link' in value ? value : null);
      })
      .catch(() => {
        if (current) setSource(null);
      });
    return () => {
      current = false;
    };
  }, [session]);
  return (
    <NeoSessionOpen
      kind={source ? neoSessionKind(source.adapter, source.link) : null}
      label={t('question.openSessionTitle', { name: source?.name ?? session })}
      disabled={!source?.link}
      busy={source === undefined || following}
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
        if (!source?.link || following) return;
        setFollowing(true);
        setRefusal(null);
        void connectionManager
          .getHub()
          .then((hub) =>
            invokeOperation<NeoQuestionSource | { ok: false; reason: string; detail?: string }>(
              hub,
              'neo.session.follow',
              { session },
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
