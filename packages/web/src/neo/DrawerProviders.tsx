import { useCallback, useEffect, useState } from 'preact/hooks';
import superpipe, { type PipelineAPI } from 'superpipe';
import {
  ProviderConnectForm,
  type ProviderConnectFormProps,
} from '../components/settings/ProviderConnectForm.tsx';
import {
  BUILT_IN_PROVIDERS,
  type BuiltInProviderPreset,
} from '../components/settings/provider-catalog.ts';
import { mergeProviderConfig, readProviderConfig } from '../components/settings/provider-config.ts';
import { type EnrichedProvider, providerStatus } from '../components/settings/provider-status.ts';
import { useProviderSignIn } from '../components/settings/useProviderSignIn.tsx';
import {
  createProvider,
  deleteProvider,
  listProviderAuthStatus,
  listProviders,
  updateProvider,
} from '../lib/api-helpers.ts';
import { connectionManager } from '../lib/connection-manager.ts';
import { t } from '../lib/i18n/index.ts';
import type { ConnectionState } from '../lib/state.ts';

const presets = BUILT_IN_PROVIDERS.filter((p) => p.authType === 'api_key' || p.signIn);
type Entry = BuiltInProviderPreset | EnrichedProvider;
type Candidate = Parameters<ProviderConnectFormProps['onConnect']>[0];
type Reply = { success: boolean; keyCheck?: string; configChanged?: boolean };
type Link = NonNullable<ReturnType<typeof connectionManager.getKeyConnection>>;
const name = (p: Entry) =>
  p.providerId === 'anthropic'
    ? 'Claude'
    : p.providerId === 'anthropic-codex'
      ? 'ChatGPT'
      : p.displayName;

function sendKey(link: Link, entry: Entry, { apiKey, region }: Candidate) {
  if (link.signal.aborted || connectionManager.getKeyConnection()?.signal !== link.signal)
    throw new Error('Connection changed');
  const params = {
    authType: 'api_key',
    isEnabled: true,
    configJson: !region
      ? undefined
      : 'id' in entry
        ? mergeProviderConfig(entry, { region })
        : JSON.stringify({ region }),
  };
  const { providerId, displayName } = entry;
  const save =
    'id' in entry
      ? {
          id: entry.id,
          params,
          expectedConfigJson: region ? (entry.configJson ?? null) : undefined,
        }
      : { params: { ...params, providerId, displayName, kind: 'built_in' } };
  const request = link.hub.request<Reply>(
    'id' in entry ? 'providers.update' : 'providers.create',
    {
      ...save,
      credentials: { apiKey },
      checkKey: true,
    },
    { timeout: 35000 }
  );
  return new Promise<Reply>((resolve, reject) => {
    const drop = () => reject(new Error('Disconnected'));
    if (link.signal.aborted) return drop();
    link.signal.addEventListener('abort', drop);
    request.then(resolve, reject).finally(() => link.signal.removeEventListener('abort', drop));
  });
}

const saveKey = (superpipe({})('drawer-provider-key-save') as PipelineAPI)
  .input(['link', 'entry', 'candidate'])
  .pipe(sendKey, ['link', 'entry', 'candidate'], 'reply')
  .pipe(
    ({ success, keyCheck, configChanged }: Reply) =>
      success && keyCheck === 'accepted'
        ? ''
        : configChanged
          ? t('providers.changed')
          : keyCheck === 'refused'
            ? t('providers.rejected')
            : t('providers.unknown'),
    'reply',
    'error'
  )
  .endAsync('error') as (link: Link, entry: Entry, candidate: Candidate) => Promise<string>;

function ProviderDetail({ entry, back }: { entry: Entry; back: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const record = 'id' in entry ? entry : undefined;
  const preset =
    record?.kind === 'custom_endpoint'
      ? undefined
      : presets.find((p) => p.providerId === entry.providerId);
  const link = connectionManager.getKeyConnection();
  const { providerId, displayName } = entry;
  const remoteChatGPT = preset?.providerId === 'anthropic-codex' && !link?.local;
  const signal = link?.signal;
  const disabledId = record?.state === 'off' ? record.id : undefined;
  const finishSignIn = useCallback(async () => {
    if (!disabledId) return back();
    setBusy(true);
    try {
      if (!signal || signal.aborted) return setError(t('providers.reconnect'));
      const result = await updateProvider(disabledId, { isEnabled: true });
      if (!result.success) return setError(t('providers.failed'));
      back();
    } catch {
      setError(t('providers.failed'));
    } finally {
      setBusy(false);
    }
  }, [disabledId, back, signal]);
  const login = useProviderSignIn({
    onComplete: finishSignIn,
    onStarted: async () => {
      if (record || providerId === 'anthropic') return;
      if (!link || link.signal.aborted) throw new Error(t('providers.reconnect'));
      const result = await createProvider({
        providerId,
        displayName,
        kind: 'built_in',
        authType: 'oauth',
        isEnabled: true,
      });
      if (!result.success) throw new Error(t('providers.failed'));
    },
  });
  const inherited =
    record?.authStatus?.credentialSource === 'inherited' && record.authStatus.method === 'oauth';
  async function submit(candidate?: Candidate) {
    setBusy(true);
    setError('');
    try {
      if (candidate && link) {
        const failure = await saveKey(link, entry, candidate);
        if (failure) return setError(failure);
      } else if (!candidate && record) {
        if (!(await deleteProvider(record.id)).success) return setError(t('providers.removeError'));
      } else return;
      back();
    } catch {
      setError(t('providers.failed'));
    } finally {
      setBusy(false);
    }
  }
  if (login.form) return <div class="px-2">{login.form}</div>;
  return (
    <div class="space-y-4 px-2 text-sm">
      {record && <p class="break-words text-fg-muted">{providerStatus(record).text}</p>}
      {preset &&
        (remoteChatGPT ? (
          <p>{t('providers.localChatGPT')}</p>
        ) : link ? (
          <ProviderConnectForm
            preset={preset}
            busy={login.pending ? 'sign-in' : busy ? 'key' : null}
            error={login.error}
            onSignIn={() => void login.signIn(providerId, name(entry))}
            initialRegion={
              record && readProviderConfig(record).region === 'global' ? 'global' : 'china'
            }
            submitLabel={t('providers.save')}
            onConnect={submit}
          />
        ) : (
          <p>{t('providers.connection')}</p>
        ))}
      {error && (
        <p role="alert" class="text-danger">
          {error}
        </p>
      )}
      {record && !inherited && (
        <button
          type="button"
          class="neo-drawer-action w-full"
          disabled={busy || login.pending}
          onClick={() => {
            if (window.confirm(t('providers.confirm', { name: name(entry) }))) void submit();
          }}
        >
          {t('providers.remove', { name: name(entry) })}
        </button>
      )}
    </div>
  );
}

export function useDrawerProviders(open: boolean, connection: ConnectionState) {
  const [records, setRecords] = useState<EnrichedProvider[]>();
  const [view, setView] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const hub = open && connection === 'connected' ? connectionManager.getHubIfConnected() : null;
  useEffect(() => {
    if (!open) setView(null);
    if (!hub) {
      setRecords(undefined);
      return;
    }
    let generation = 0;
    async function load() {
      const attempt = ++generation;
      try {
        const [list, auth] = await Promise.all([
          listProviders({ forSettings: true }),
          listProviderAuthStatus(),
        ]);
        if (attempt === generation) {
          setRecords(
            list.providers.map((p) => ({
              ...p,
              authStatus: auth.providers.find((a) => a.id === p.providerId),
            }))
          );
          setFailed(false);
        }
      } catch {
        if (attempt === generation) setFailed(true);
      }
    }
    const off = hub.onEvent('providers.changed', load);
    void load();
    return () => {
      generation++;
      off();
    };
  }, [hub, open]);
  const ready = records?.filter((p) => p.state === 'ready').map(name);
  const added = records ?? [];
  const available = presets.filter((p) => !added.some((r) => r.providerId === p.providerId));
  const selected = [...added, ...available].find((p) => p.providerId === view);
  const back = useCallback(
    () => setView((current) => (current === view ? (view ? '' : null) : current)),
    [view]
  );
  const row = (
    <button
      type="button"
      class="neo-drawer-row w-full text-sm hover:bg-fill-soft"
      onClick={() => setView('')}
    >
      <span class="shrink-0">{t('providers.title')}</span>
      <span class="truncate text-fg-muted">
        {failed ? t('providers.unavailable') : ready ? ready.join(', ') || t('providers.add') : '…'}
      </span>
    </button>
  );
  if (view === null) return { row };
  function group(title: string, entries: Entry[]) {
    return entries.length ? (
      <section class="neo-drawer-section mb-4">
        <h3 class="px-2 text-xs text-fg-muted">{title}</h3>
        {entries.map((p) => (
          <button
            type="button"
            key={p.providerId}
            class="neo-drawer-row w-full hover:bg-fill-soft"
            onClick={() => setView(p.providerId)}
          >
            <span class="truncate">{name(p)}</span>
            <span class="shrink-0 text-xs text-fg-muted">
              {'state' in p
                ? t(`providers.${p.state}`)
                : p.authType === 'oauth'
                  ? t('providers.signIn')
                  : p.signIn
                    ? t('providers.signInOrKey')
                    : t('providers.key')}{' '}
              ›
            </span>
          </button>
        ))}
      </section>
    ) : null;
  }
  const page = !hub ? (
    <p>{t('providers.reconnect')}</p>
  ) : failed ? (
    <p role="alert">{t('providers.loadError')}</p>
  ) : !records ? (
    <p>{t('providers.loading')}</p>
  ) : selected ? (
    <ProviderDetail
      key={'id' in selected && selected.authType !== 'oauth' ? selected.id : selected.providerId}
      entry={selected}
      back={back}
    />
  ) : (
    <>
      {group(t('providers.added'), added)}
      {group(t('providers.more'), available)}
    </>
  );
  return { page, back, title: selected ? name(selected) : t('providers.title') };
}
