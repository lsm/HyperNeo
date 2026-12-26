import { isDesktopLinkHost, openExternalLink } from '../../lib/external-links.ts';
import { useState } from 'preact/hooks';
import { english, locale, t } from '../../lib/i18n/index.ts';
import { cn } from '../../lib/utils.ts';
import { Button } from '../ui/Button.tsx';
import { FORM_CONTROL_CLASS, FORM_LABEL_CLASS } from '../ui/FormField.tsx';
import { Spinner } from '../ui/Spinner.tsx';

export interface OAuthFlowState {
  providerId: string;
  providerName: string;
  authUrl?: string;
  userCode?: string;
  verificationUri?: string;
}

interface OAuthSignInProps {
  inDrawer?: boolean;
  authUrl?: string;
  userCode?: string;
  verificationUri?: string;
  onCancel: () => void;
  onComplete: () => void;
  onSubmitCallback?: (input: string) => Promise<{ success: boolean; error?: string }>;
}

export function OAuthSignIn({
  inDrawer,
  authUrl,
  userCode,
  verificationUri,
  onCancel,
  onComplete,
  onSubmitCallback,
}: OAuthSignInProps) {
  const [copied, setCopied] = useState(false);
  const [callbackInput, setCallbackInput] = useState('');
  const [callbackSubmitting, setCallbackSubmitting] = useState(false);
  const [callbackError, setCallbackError] = useState<string | null>(null);
  const text = inDrawer ? t : english;
  const [beforeLink, afterLink] = text('providers.oauth.openOnDevice').split('{url}');
  const device = userCode && verificationUri ? { userCode, verificationUri } : null;

  const copyAndOpen = async (target: { userCode: string; verificationUri: string }) => {
    const copying = navigator.clipboard?.writeText(target.userCode);
    openExternalLink(target.verificationUri);
    try {
      await copying;
      setCopied(Boolean(copying));
    } catch {
      setCopied(false);
    }
  };

  const callbackFailure = (error?: string) =>
    (inDrawer && locale.value !== 'en' ? undefined : error) || text('providers.oauth.invalidCode');

  const submitCallback = async () => {
    if (!onSubmitCallback || !callbackInput.trim() || callbackSubmitting) return;
    setCallbackSubmitting(true);
    setCallbackError(null);
    try {
      const response = await onSubmitCallback(callbackInput.trim());
      if (response.success) {
        onComplete();
        return;
      }
      setCallbackError(callbackFailure(response.error));
    } catch (err) {
      setCallbackError(callbackFailure(err instanceof Error ? err.message : undefined));
    } finally {
      setCallbackSubmitting(false);
    }
  };

  return (
    <div>
      {device ? (
        <div class="space-y-4">
          <p class="text-sm text-fg-soft">{text('providers.oauth.enterDeviceCode')}</p>
          <code class="block select-all rounded-lg border border-line bg-bg py-4 text-center font-mono text-2xl tracking-[0.2em] text-fg">
            {device.userCode}
          </code>
          <Button fullWidth onClick={() => void copyAndOpen(device)}>
            {text('providers.oauth.copyAndOpen')}
          </Button>
          <p class="break-words text-center text-xs text-fg-faint">
            {copied && `${text('providers.oauth.codeCopied')} `}
            {beforeLink}
            <a
              href={device.verificationUri}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(event) => {
                if (!isDesktopLinkHost()) return;
                event.preventDefault();
                openExternalLink(event.currentTarget.href);
              }}
              class="text-accent hover:underline"
            >
              {device.verificationUri}
            </a>
            {afterLink}
          </p>
        </div>
      ) : (
        <div class="space-y-5">
          {authUrl && (
            <div class="space-y-3">
              <p class="text-sm text-fg-soft">
                {text(
                  onSubmitCallback ? 'providers.oauth.returnWithCode' : 'providers.oauth.returnHere'
                )}
              </p>
              <Button fullWidth onClick={() => openExternalLink(authUrl)}>
                {text('providers.oauth.openPage')}
              </Button>
            </div>
          )}
          {authUrl && onSubmitCallback && (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void submitCallback();
              }}
            >
              <label for="oauth-callback" class={FORM_LABEL_CLASS}>
                {text('providers.oauth.codeLabel')}
              </label>
              <div class="flex gap-2">
                <input
                  id="oauth-callback"
                  type="text"
                  autocomplete="off"
                  placeholder={text('providers.oauth.pasteCode')}
                  value={callbackInput}
                  disabled={callbackSubmitting}
                  onInput={(event) => setCallbackInput(event.currentTarget.value)}
                  class={cn(FORM_CONTROL_CLASS, 'min-w-0 flex-1 font-mono')}
                />
                <Button
                  type="submit"
                  size="sm"
                  variant="secondary"
                  loading={callbackSubmitting}
                  disabled={callbackSubmitting || !callbackInput.trim()}
                >
                  {text('providers.oauth.finish')}
                </Button>
              </div>
              {callbackError && (
                <p role="alert" class="mt-2 break-words text-xs text-danger-soft">
                  {callbackError}
                </p>
              )}
            </form>
          )}
        </div>
      )}

      <div class="mt-5 flex items-center justify-between gap-3">
        <span class="flex items-center gap-2 text-xs text-fg-muted">
          {!onSubmitCallback && (
            <>
              <Spinner size="xs" />
              {text('providers.oauth.waiting')}
            </>
          )}
        </span>
        <Button variant="ghost" size="sm" onClick={onCancel}>
          {text('providers.oauth.cancel')}
        </Button>
      </div>
    </div>
  );
}
