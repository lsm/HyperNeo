import { useEffect, useState } from 'preact/hooks';
import {
  listProviderAuthStatus,
  loginProvider,
  submitProviderCallback,
} from '../../lib/api-helpers.ts';
import { locale, t } from '../../lib/i18n/index.ts';
import { Modal } from '../ui/Modal.tsx';
import { OAuthSignIn, type OAuthFlowState } from './OAuthSignIn.tsx';

export function useProviderSignIn(options?: {
  inDrawer?: boolean;
  prepare?: () => Promise<unknown>;
  onStarted?: () => Promise<void>;
  onComplete?: () => void;
}) {
  const [flow, setFlow] = useState<OAuthFlowState | null>(null);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | { providerName: string } | null>(null);
  const error =
    failure && typeof failure !== 'string'
      ? t('providers.signInFailed', {
          name: failure.providerName,
          retry: t('live.tryAgain'),
        })
      : failure;
  const onComplete = options?.onComplete;
  const complete = () => {
    setFlow(null);
    onComplete?.();
  };

  useEffect(() => {
    if (!onComplete || !flow || flow.providerId === 'anthropic') return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      const status = await listProviderAuthStatus().catch(() => null);
      if (stopped) return;
      const provider = status?.providers.find(({ id }) => id === flow.providerId);
      const state = provider?.signIn ?? (provider?.isAuthenticated ? 'done' : 'waiting');
      if (state === 'failed') {
        setFlow(null);
        setFailure({ providerName: flow.providerName });
        return;
      }
      if (state === 'done') {
        complete();
        return;
      }
      timer = setTimeout(check, 2000);
    };
    timer = setTimeout(check, 2000);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [flow, onComplete]);

  const signIn = async (
    providerId: string,
    providerName = providerId === 'anthropic' ? 'Claude' : providerId
  ) => {
    if (pending) return;
    const failureMessage = (error?: string) =>
      (options?.inDrawer && locale.value !== 'en' ? undefined : error) || { providerName };
    setPending(true);
    setFailure(null);
    try {
      if (options?.prepare) await options.prepare();
      const response = await loginProvider(providerId);
      if (!response.success) return setFailure(failureMessage(response.error));
      if (options?.onStarted) await options.onStarted();
      setFlow({ ...response, providerId, providerName });
    } catch (err) {
      setFailure(failureMessage(err instanceof Error ? err.message : undefined));
    } finally {
      setPending(false);
    }
  };

  const form = flow && (
    <OAuthSignIn
      inDrawer={options?.inDrawer}
      authUrl={flow.authUrl}
      userCode={flow.userCode}
      verificationUri={flow.verificationUri}
      onCancel={() => setFlow(null)}
      onComplete={complete}
      onSubmitCallback={
        flow.providerId === 'anthropic'
          ? (input) => submitProviderCallback(flow.providerId, input)
          : undefined
      }
    />
  );
  const modal = flow && (
    <Modal isOpen onClose={() => setFlow(null)} title={`Sign in to ${flow.providerName}`} size="sm">
      {form}
    </Modal>
  );
  return { signIn, pending, error, modal, form };
}
