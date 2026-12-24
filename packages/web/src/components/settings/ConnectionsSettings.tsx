import { isDesktopLinkHost, openExternalLink } from '../../lib/external-links.ts';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import superpipe, { type PipelineAPI } from 'superpipe';
import { connectionManager } from '../../lib/connection-manager';
import { invokeOperation } from '../../lib/operations.ts';
import { t, type MessageKey } from '../../lib/i18n/index.ts';
import { Button } from '../ui/Button.tsx';
import { FORM_CONTROL_CLASS } from '../ui/FormField.tsx';
import { SettingsSection, SettingsGroup } from './SettingsSection.tsx';

type Provider = 'google' | 'microsoft';
type Account = {
  id: string;
  provider: Provider;
  email: string;
  scopes: string[];
  health: 'healthy' | 'reconnect_needed' | 'disconnected';
};
type Attempt = {
  state: 'pending' | 'complete' | 'failed' | 'missing';
  reason?: string;
  authorizeUrl?: string;
  storage?: { warning?: string };
};
type Command = { provider: Provider; action: 'connect' | 'disconnect'; input: unknown };
type Receipt = Partial<Attempt> & { ok?: boolean };
type View = { accounts: Account[]; attempt: Attempt; provider: Provider };
const call = async <T,>(name: Parameters<typeof invokeOperation>[1], input: unknown = {}) =>
  invokeOperation<T>(await connectionManager.getHub(), name, input);

const update = (superpipe({})('connection-settings') as PipelineAPI)
  .input(['provider', 'command', 'watch'])
  .pipe(
    (command?: Command) =>
      command
        ? call<Receipt>(`connections.${command.provider}.${command.action}`, command.input)
        : null,
    'command',
    'receipt'
  )
  .pipe(
    (_receipt: Receipt | null) =>
      Promise.all([
        call<{ connections: Account[] }>('connections.list'),
        ...(['google', 'microsoft'] as Provider[]).map(async (name) => ({
          provider: name,
          attempt: await call<Attempt>(`connections.${name}.login`),
        })),
      ]),
    'receipt',
    'snapshot'
  )
  .pipe(
    (
      [rows, ...attempts]: [
        { connections: Account[] },
        ...{ provider: Provider; attempt: Attempt }[],
      ],
      receipt: Receipt | null,
      provider: Provider | null,
      watch: Provider | null
    ) => {
      const find = (name: Provider | null, state: Attempt['state']) =>
        attempts.find((item) => item.provider === name && item.attempt.state === state);
      const selected =
        find(watch, 'pending') ??
        find(provider, 'pending') ??
        attempts.find(({ attempt }) => attempt.state === 'pending') ??
        find(watch, 'failed') ??
        find(provider, 'failed') ??
        (provider === null
          ? attempts.find(({ attempt }) => attempt.state === 'failed')
          : undefined) ??
        attempts.find((item) => item.provider === provider) ??
        attempts.find(({ attempt }) => attempt.state !== 'missing') ??
        attempts[0];
      return { accounts: rows.connections, ...selected, receipt };
    },
    ['snapshot', 'receipt', 'provider', 'watch'],
    'view'
  )
  .endAsync('view') as (
  provider: Provider | null,
  command?: Command,
  watch?: Provider | null
) => Promise<View & { receipt: Receipt | null }>;

const scopeLabels: Record<string, MessageKey> = {
  openid: 'connections.identity',
  email: 'connections.email',
  'https://www.googleapis.com/auth/gmail.readonly': 'connections.gmailRead',
  'https://www.googleapis.com/auth/gmail.compose': 'connections.gmailDraft',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly': 'connections.calendars',
  'https://www.googleapis.com/auth/calendar.events.readonly': 'connections.events',
  'Mail.ReadWrite': 'connections.outlookMail',
  'Calendars.Read': 'connections.outlookCalendars',
  profile: 'connections.profile',
  offline_access: 'connections.offlineAccess',
};

const copy = {
  google: {
    connect: 'connections.connect',
    pending: 'connections.pending',
    continue: 'connections.continue',
    setup: 'connections.setup',
    clientId: 'connections.clientId',
    sameAccount: 'connections.sameAccount',
    failed: 'connections.failed',
  },
  microsoft: {
    connect: 'connections.connectMicrosoft',
    pending: 'connections.pendingMicrosoft',
    continue: 'connections.continueMicrosoft',
    setup: 'connections.setupMicrosoft',
    clientId: 'connections.clientIdMicrosoft',
    sameAccount: 'connections.sameAccountMicrosoft',
    failed: 'connections.failedMicrosoft',
  },
} satisfies Record<Provider, Record<string, MessageKey>>;

export function ConnectionsSettings() {
  const [view, setView] = useState<View>({
    accounts: [],
    attempt: { state: 'missing' },
    provider: 'google',
  });
  const [error, setError] = useState('');
  const [readError, setReadError] = useState('');
  const [busy, setBusy] = useState(false);
  const [provider, setProvider] = useState<Provider | null>(null);
  const [setup, setSetup] = useState<{ connectionId?: string } | null>(null);
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [consentUrls, setConsentUrls] = useState<Partial<Record<Provider, string>>>({});
  const popup = useRef<Window | null>(null);
  const watched = useRef<Provider | null>(null);
  const revision = useRef(0);
  const issued = useRef(0);
  const applied = useRef(0);
  const reload = useCallback(async (from: Provider | null, command?: Command) => {
    const started = revision.current;
    const sequence = ++issued.current;
    let next: Awaited<ReturnType<typeof update>>;
    try {
      next = await update(from, command, watched.current);
    } catch (failure) {
      if (started !== revision.current || sequence < applied.current) return null;
      throw failure;
    }
    if (started !== revision.current || (!command && sequence < applied.current))
      return next.receipt;
    applied.current = Math.max(applied.current, sequence);
    if (command) revision.current++;
    watched.current =
      next.attempt.state === 'pending' ||
      (next.attempt.state === 'failed' && watched.current === next.provider)
        ? next.provider
        : null;
    setReadError('');
    if (from === null) setProvider((current) => current ?? next.provider);
    setView(next);
    return next.receipt;
  }, []);
  useEffect(() => {
    const load = () => {
      void reload(provider).catch((failure: unknown) => setReadError(String(failure)));
    };
    load();
    const timer = setInterval(load, view.attempt.state === 'pending' ? 1000 : 15000);
    return () => clearInterval(timer);
  }, [reload, provider, view.attempt.state]);
  const text = copy[provider ?? 'google'];
  const statusText = copy[view.provider];
  const act = async (command: Command) => {
    revision.current++;
    if (command.provider !== watched.current) watched.current = command.provider;
    if (command.provider !== provider) {
      setClientId('');
      setClientSecret('');
    }
    setBusy(true);
    setError('');
    setProvider(command.provider);
    const desktop = isDesktopLinkHost();
    const window =
      !desktop && command.action === 'connect'
        ? globalThis.window.open('about:blank', '_blank')
        : null;
    if (window) window.opener = null;
    try {
      const receipt = await reload(command.provider, command);
      if (receipt?.reason === 'client_not_configured') {
        setClientId('');
        setClientSecret('');
        setSetup(command.input as { connectionId?: string });
      } else if (receipt?.state === 'failed' || receipt?.ok === false) {
        setError(receipt.reason ?? t(copy[command.provider].failed));
      } else if (receipt?.authorizeUrl) {
        popup.current?.close();
        popup.current = window;
        setConsentUrls((urls) => ({ ...urls, [command.provider]: receipt.authorizeUrl }));
        if (desktop) openExternalLink(receipt.authorizeUrl);
        else if (window) window.location.href = receipt.authorizeUrl;
        setSetup(null);
        return;
      }
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
    window?.close();
  };
  const failure =
    error || readError || (view.attempt.state === 'failed' ? view.attempt.reason : '');
  return (
    <SettingsSection
      title={t('connections.connectedAccounts')}
      description={t('connections.description')}
      actions={
        <div class="flex flex-wrap justify-end gap-2">
          {(['google', 'microsoft'] as const).map((next) => (
            <Button
              key={next}
              disabled={busy}
              onClick={() => {
                revision.current++;
                if (view.attempt.state === 'failed' && view.provider !== next) {
                  watched.current = null;
                  setView((current) => ({ ...current, attempt: { state: 'missing' } }));
                }
                setProvider(next);
                setError('');
                setClientId('');
                setClientSecret('');
                if (
                  next === 'google' &&
                  view.accounts.some(
                    (account) => account.provider === next && account.health !== 'disconnected'
                  )
                ) {
                  void act({ provider: next, action: 'connect', input: {} });
                  return;
                }
                setSetup({});
              }}
            >
              {t(copy[next].connect)}
            </Button>
          ))}
        </div>
      }
    >
      {failure && (
        <p role="alert" class="text-sm text-danger">
          {t(error || readError ? text.failed : statusText.failed)}:{' '}
          {failure === 'account_mismatch'
            ? t(error || readError ? text.sameAccount : statusText.sameAccount)
            : failure}
        </p>
      )}
      {view.attempt.storage?.warning && (
        <p class="text-sm text-warning">{t('connections.storageWarning')}</p>
      )}
      {view.attempt.state === 'pending' && (
        <p role="status" class="text-sm text-fg-soft">
          {t(statusText.pending)}
          {consentUrls[view.provider] && (
            <a
              class="ml-2 text-accent hover:underline"
              href={consentUrls[view.provider]}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(event) => {
                if (!isDesktopLinkHost()) return;
                event.preventDefault();
                openExternalLink(event.currentTarget.href);
              }}
            >
              {t(statusText.continue)}
            </a>
          )}
        </p>
      )}
      {setup && (
        <SettingsGroup>
          <form
            class="st-block"
            onSubmit={(event) => {
              event.preventDefault();
              void act({
                provider: provider ?? 'google',
                action: 'connect',
                input: {
                  ...setup,
                  clientId,
                  ...(provider === 'google' && clientSecret ? { clientSecret } : {}),
                },
              });
              setClientSecret('');
            }}
          >
            <p class="text-sm text-fg-soft">{t(text.setup)}</p>
            <label class="block text-sm text-fg-soft">
              {t(text.clientId)}
              <input
                class={FORM_CONTROL_CLASS}
                required
                value={clientId}
                autoComplete="off"
                onInput={(event) => setClientId(event.currentTarget.value)}
              />
            </label>
            {provider === 'google' && (
              <label class="block text-sm text-fg-soft">
                {t('connections.clientSecret')}
                <input
                  class={FORM_CONTROL_CLASS}
                  type="password"
                  value={clientSecret}
                  autoComplete="off"
                  onInput={(event) => setClientSecret(event.currentTarget.value)}
                />
              </label>
            )}
            <div class="flex gap-2">
              <Button type="submit" disabled={busy}>
                {t(text.continue)}
              </Button>
              <Button
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  setSetup(null);
                  setClientSecret('');
                }}
              >
                {t('connections.cancel')}
              </Button>
            </div>
          </form>
        </SettingsGroup>
      )}
      <SettingsGroup>
        {!view.accounts.length && (
          <div class="st-empty">
            <p class="st-empty-desc">{t('connections.empty')}</p>
          </div>
        )}
        {view.accounts.map((account) => (
          <div key={account.id} class="st-trow flex-wrap items-start">
            <div class="st-trow-body min-w-48">
              <p class="st-trow-name break-all whitespace-normal">{account.email}</p>
              <p class="text-sm text-fg-soft">{t(`connections.${account.health}`)}</p>
              <p class="mt-2 text-xs text-fg-muted">{t('connections.scopes')}</p>
              <ul class="text-sm text-fg-soft">
                {account.scopes.map((scope) => (
                  <li key={scope} class="break-all" title={scope}>
                    {scopeLabels[scope] ? t(scopeLabels[scope]) : scope}
                  </li>
                ))}
              </ul>
            </div>
            <div class="flex flex-wrap gap-2">
              {(['connect', 'disconnect'] as const).map((action) => (
                <Button
                  key={action}
                  variant="secondary"
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    void act({
                      provider: account.provider,
                      action,
                      input: { connectionId: account.id },
                    })
                  }
                >
                  {t(`connections.${action === 'connect' ? 'reconnect' : action}`)}
                </Button>
              ))}
            </div>
          </div>
        ))}
      </SettingsGroup>
    </SettingsSection>
  );
}
