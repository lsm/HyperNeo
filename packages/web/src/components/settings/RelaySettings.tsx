import { useEffect, useState } from 'preact/hooks';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { RelaySettingsResult } from '@hyperneo/shared/types/relay-settings';
import { connectionManager } from '../../lib/connection-manager';
import { isDesktopLinkHost, openExternalLink } from '../../lib/external-links.ts';
import { invokeOperation } from '../../lib/operations.ts';
import { Button } from '../ui/Button.tsx';
import { SettingsBlock, SettingsGroup, SettingsSection } from './SettingsSection.tsx';

type Status = Extract<RelaySettingsResult, { kind: 'status' }>;
const failed = 'Remote access could not be turned on.';

function note({ state, local, detail }: Status, problem?: string) {
  if (state === 'connecting') return 'Connecting…';
  if (state === 'retrying') return `Reconnecting… ${detail ?? ''}`;
  if (state === 'connected' || state === 'offline') return detail;
  if (!local) return 'Turn it on in HyperNeo on the computer it runs on.';
  if (state === 'authorizing') return 'Finish signing in in your browser.';
  return problem ?? detail;
}

type Input = { action: 'start' | 'status' };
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
  const [signInUrl, setSignInUrl] = useState<string>();
  const [opening, setOpening] = useState(false);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let mounted = true;
    const refresh = async () => {
      try {
        const result = await relay({ action: 'status' });
        if (mounted && result.kind === 'status') setStatus(result);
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
    };
  }, []);

  async function turnOn() {
    setProblem(undefined);
    setSignInUrl(undefined);
    setOpening(true);
    const desktop = isDesktopLinkHost();
    const tab = desktop ? null : window.open('about:blank', '_blank');
    if (tab) tab.opener = null;
    try {
      const result = await relay({ action: 'start' });
      if (result.kind === 'authorization') {
        setSignInUrl(result.url);
        if (desktop) openExternalLink(result.url);
        else if (tab) tab.location.href = result.url;
        return;
      }
      setProblem(result.kind === 'refused' ? result.detail : failed);
      tab?.close();
    } catch {
      setProblem(failed);
      tab?.close();
    } finally {
      setOpening(false);
    }
  }

  const state = status?.state;
  const off = state === 'signed-out' || state === 'authorizing';
  const detail = status && note(status, problem);
  return (
    <SettingsSection
      title="Remote access"
      description="Reach HyperNeo on this computer from your phone, wherever you are."
    >
      <SettingsGroup>
        <SettingsBlock>
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="min-w-0 text-sm">
              <p role="status" class="font-medium text-fg">
                {status ? (off ? 'Off' : 'On') : 'Checking…'}
              </p>
              {detail && <p class="text-fg-muted">{detail}</p>}
              {state === 'authorizing' && signInUrl && (
                <a
                  class="text-accent hover:underline"
                  href={signInUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Open the sign-in page
                </a>
              )}
            </div>
            {status?.local && off && (
              <Button disabled={opening} onClick={() => void turnOn()}>
                Turn on
              </Button>
            )}
          </div>
        </SettingsBlock>
      </SettingsGroup>
    </SettingsSection>
  );
}
