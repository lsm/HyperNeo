import { isDesktopLinkHost, openExternalLink } from '../../lib/external-links.ts';
import { useState } from 'preact/hooks';
import { cn } from '../../lib/utils.ts';
import { Button } from '../ui/Button.tsx';
import { FORM_CONTROL_CLASS, FORM_LABEL_CLASS } from '../ui/FormField.tsx';
import { Modal } from '../ui/Modal.tsx';
import { Spinner } from '../ui/Spinner.tsx';

export interface OAuthFlowState {
  providerId: string;
  providerName: string;
  authUrl?: string;
  userCode?: string;
  verificationUri?: string;
}

interface OAuthModalProps {
  providerName: string;
  authUrl?: string;
  userCode?: string;
  verificationUri?: string;
  onCancel: () => void;
  onComplete: () => void;
  onSubmitCallback?: (input: string) => Promise<{ success: boolean; error?: string }>;
}

export function OAuthModal({
  providerName,
  authUrl,
  userCode,
  verificationUri,
  onCancel,
  onComplete,
  onSubmitCallback,
}: OAuthModalProps) {
  const [copied, setCopied] = useState(false);
  const [callbackInput, setCallbackInput] = useState('');
  const [callbackSubmitting, setCallbackSubmitting] = useState(false);
  const [callbackError, setCallbackError] = useState<string | null>(null);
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
      setCallbackError(response.error || 'That code did not work. Try again.');
    } catch (err) {
      setCallbackError(err instanceof Error ? err.message : 'That code did not work. Try again.');
    } finally {
      setCallbackSubmitting(false);
    }
  };

  return (
    <Modal isOpen onClose={onCancel} title={`Sign in to ${providerName}`} size="sm">
      {device ? (
        <div class="space-y-4">
          <p class="text-sm text-fg-soft">Enter this code on the sign-in page:</p>
          <code class="block select-all rounded-lg border border-line bg-bg py-4 text-center font-mono text-2xl tracking-[0.2em] text-fg">
            {device.userCode}
          </code>
          <Button fullWidth onClick={() => void copyAndOpen(device)}>
            Copy code and open page
          </Button>
          <p class="break-words text-center text-xs text-fg-faint">
            {copied ? 'Code copied. ' : ''}You can also open{' '}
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
            </a>{' '}
            on any device.
          </p>
        </div>
      ) : (
        <div class="space-y-5">
          {authUrl && (
            <div class="space-y-3">
              <p class="text-sm text-fg-soft">
                {onSubmitCallback
                  ? 'Sign in on the page that opens, then come back with the code it shows.'
                  : 'Sign in on the page that opens, then come back here.'}
              </p>
              <Button fullWidth onClick={() => openExternalLink(authUrl)}>
                Open sign-in page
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
                Code from the page
              </label>
              <div class="flex gap-2">
                <input
                  id="oauth-callback"
                  type="text"
                  autocomplete="off"
                  placeholder="Paste the code"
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
                  Finish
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
              Waiting for you to finish signing in…
            </>
          )}
        </span>
        <Button variant="ghost" size="sm" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </Modal>
  );
}
