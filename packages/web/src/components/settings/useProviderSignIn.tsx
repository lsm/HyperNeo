import { useEffect, useState } from 'preact/hooks';
import {
  listProviderAuthStatus,
  loginProvider,
  submitProviderCallback,
} from '../../lib/api-helpers.ts';
import { Modal } from '../ui/Modal.tsx';
import { OAuthSignIn, type OAuthFlowState } from './OAuthSignIn.tsx';

export function useProviderSignIn(options?: {
  prepare?: () => Promise<unknown>;
  onComplete?: () => void;
}) {
  const [flow, setFlow] = useState<OAuthFlowState | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
      if (
        status?.providers.some(
          ({ id, isAuthenticated }) => id === flow.providerId && isAuthenticated
        )
      ) {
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
    setPending(true);
    setError(null);
    try {
      if (options?.prepare) await options.prepare();
      const response = await loginProvider(providerId);
      if (!response.success) throw new Error(response.error || 'Failed to start login');
      setFlow({ ...response, providerId, providerName });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Login failed');
    } finally {
      setPending(false);
    }
  };

  const modal = flow && (
    <Modal isOpen onClose={() => setFlow(null)} title={`Sign in to ${flow.providerName}`} size="sm">
      <OAuthSignIn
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
    </Modal>
  );
  return { signIn, pending, error, modal };
}
