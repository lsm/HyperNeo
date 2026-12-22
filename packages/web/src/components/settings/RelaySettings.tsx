import { useEffect, useRef, useState } from 'preact/hooks';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { RelaySettingsResult } from '@hyperneo/shared/types/relay-settings';
import { connectionManager } from '../../lib/connection-manager';
import { invokeOperation } from '../../lib/operations.ts';
import { Button } from '../ui/Button.tsx';
import { SettingsGroup, SettingsRow } from './SettingsSection.tsx';

type Status = Extract<RelaySettingsResult, { kind: 'status' }>;
const labels: Record<Status['state'], string> = {
  'signed-out': 'Not signed in',
  authorizing: 'Waiting for sign-in',
  connecting: 'Relay: connecting',
  connected: 'Relay: connected',
  offline: 'Relay: offline',
  retrying: 'Relay: offline, retrying',
};

type Input = { action: 'start' | 'status' } | { action: 'cancel'; attempt: string };
const relay = (superpipe({})('daemon.relay') as PipelineAPI)
  .input('input')
  .pipe(
    (input: Input) => {
      const hub = connectionManager.getHubIfConnected();
      if (!hub) throw new Error('Daemon unavailable');
      return invokeOperation<RelaySettingsResult>(hub, 'daemon.relay', input);
    },
    'input',
    'reply'
  )
  .endAsync('reply') as (input: Input) => Promise<RelaySettingsResult>;

export function RelaySettings() {
  const [status, setStatus] = useState<Status>();
  const [problem, setProblem] = useState<string>();
  const [windowUnavailable, setWindowUnavailable] = useState(false);
  const [opening, setOpening] = useState(false);
  type Popup = { window: Window; attempt?: string };
  const popup = useRef<Popup | undefined>(undefined);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let mounted = true;
    const refresh = async () => {
      try {
        const active = popup.current;
        const attempt = active?.attempt;
        const result = await relay({ action: 'status' });
        if (!mounted || result.kind !== 'status') return;
        setStatus(result);
        if (active && attempt && active === popup.current) {
          const waiting = result.state === 'authorizing';
          setWindowUnavailable(waiting && active.window.closed);
          if (!waiting) {
            active.window.close();
            popup.current = undefined;
          }
        }
      } catch {
        if (mounted) setStatus(undefined);
      } finally {
        if (mounted) timer = setTimeout(refresh, 1_000);
      }
    };
    void refresh();
    return () => {
      mounted = false;
      clearTimeout(timer);
      popup.current?.window.close();
      if (popup.current?.attempt)
        void relay({ action: 'cancel', attempt: popup.current.attempt }).catch(() => {});
      popup.current = undefined;
    };
  }, []);

  async function signIn() {
    setProblem(undefined);
    const browser = window.open('', '_blank', 'popup');
    if (!browser) {
      setProblem('Allow pop-ups for this page, then retry.');
      return;
    }
    browser.opener = null;
    popup.current?.window.close();
    const active: Popup = { window: browser };
    popup.current = active;
    setOpening(true);
    try {
      setWindowUnavailable(false);
      const result = await relay({ action: 'start' });
      if (result.kind !== 'authorization') {
        setProblem(result.kind === 'refused' ? result.detail : 'Relay could not start sign-in.');
        browser.close();
        return;
      }
      if (browser.closed) {
        await relay({ action: 'cancel', attempt: result.attempt });
        return;
      }
      active.attempt = result.attempt;
      browser.location.href = result.url;
      setStatus({ kind: 'status', local: true, state: 'authorizing' });
    } catch {
      browser.close();
      setProblem('Relay could not start sign-in.');
    } finally {
      if (popup.current === active && !active.attempt) popup.current = undefined;
      setOpening(false);
    }
  }

  const lostPopup = status?.local && (windowUnavailable || !popup.current);
  const state = lostPopup && status?.state === 'authorizing' ? 'signed-out' : status?.state;
  const detail =
    state === 'signed-out'
      ? (problem ??
        (lostPopup && status?.state === 'authorizing'
          ? 'The sign-in window is no longer available.'
          : status?.detail))
      : status?.detail;
  return (
    <SettingsGroup>
      <SettingsRow label="Relay" layout="stacked">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="text-fg-muted">
            <p role="status">{state ? labels[state] : 'Reading Relay status…'}</p>
            {status && !status.local && (
              <p>
                Run <code>hyperneo remote login</code> on the daemon computer to sign in.
              </p>
            )}
            {detail && <p>{detail}</p>}
          </div>
          {status?.local && state === 'signed-out' && (
            <Button variant="secondary" disabled={opening} onClick={() => void signIn()}>
              {detail ? 'Retry' : 'Sign in'}
            </Button>
          )}
        </div>
      </SettingsRow>
    </SettingsGroup>
  );
}
