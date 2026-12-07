import { useEffect, useState } from 'preact/hooks';
import { connectionManager } from '../../lib/connection-manager.ts';
import { PairPhoneFlow } from '../settings/PairPhoneFlow.tsx';
import { useProviderSignIn } from '../settings/useProviderSignIn.tsx';
import { Button } from '../ui/Button.tsx';
import { FormField, formControlClass } from '../ui/FormField.tsx';
import { BrowserJoinPage } from './BrowserJoinPage.tsx';
import { PairPage } from './PairPage.tsx';
import { redeemSetupLink, renameSetupDevice, type SetupRefusal } from './setup-client.ts';

type Step = 'opening' | 'name' | 'provider' | 'phone';

function ProviderStep({ onNext }: { onNext: () => void }) {
  const { signIn, pending, error, modal } = useProviderSignIn({
    prepare: () => connectionManager.getHub(),
    onComplete: onNext,
  });
  return (
    <section class="space-y-4" aria-labelledby="setup-provider">
      <h2 id="setup-provider" class="text-sm font-medium">
        Sign in to a model provider
      </h2>
      <div class="flex flex-wrap gap-2">
        <Button variant="secondary" disabled={pending} onClick={() => void signIn('anthropic')}>
          Sign in to Claude
        </Button>
        <Button
          variant="secondary"
          disabled={pending}
          onClick={() => void signIn('anthropic-codex', 'OpenAI')}
        >
          Sign in to OpenAI
        </Button>
        <Button variant="ghost" disabled={pending} onClick={onNext}>
          Skip
        </Button>
      </div>
      {error && (
        <p class="text-sm text-danger" role="alert">
          {error}
        </p>
      )}
      {modal}
    </section>
  );
}

export function SetupPage({ resuming = false }: { resuming?: boolean }) {
  const [step, setStep] = useState<Step>(resuming ? 'name' : 'opening');
  const [refusal, setRefusal] = useState<SetupRefusal | null>(null);
  const [name, setName] = useState('');
  const [naming, setNaming] = useState(false);
  const [nameError, setNameError] = useState(false);

  useEffect(() => {
    if (resuming) return;
    let active = true;
    const token = location.hash.slice(1);
    history.replaceState(null, '', location.pathname);
    void redeemSetupLink(token).then((refusal) => {
      if (!active) return;
      if (refusal) {
        history.replaceState(null, '', '/pair');
        setRefusal(refusal);
      } else {
        history.replaceState({ setupGranted: true }, '', location.pathname);
        setStep('name');
      }
    });
    return () => {
      active = false;
    };
  }, [resuming]);

  const clearSetup = () => history.replaceState(null, '', location.pathname);

  const rename = async (event: Event) => {
    event.preventDefault();
    if (naming || !name.trim()) return;
    setNaming(true);
    setNameError(false);
    try {
      const result = await renameSetupDevice(name.trim());
      if (result.ok) setStep('provider');
      else setNameError(true);
    } catch {
      setNameError(true);
    } finally {
      setNaming(false);
    }
  };

  if (refusal?.hasOwner) return <BrowserJoinPage setupNotice={refusal.notice} />;
  if (refusal) return <PairPage notice={refusal.notice} />;
  return (
    <main class="flex min-h-screen items-center justify-center bg-bg px-4 py-6 text-fg">
      <div class="w-full max-w-md space-y-5 rounded-lg border border-line bg-surface p-6">
        <h1 class="text-lg font-semibold">Set up HyperNeo</h1>
        {step === 'opening' && (
          <p class="text-sm text-fg-muted" role="status">
            Opening setup…
          </p>
        )}
        {step === 'name' && (
          <form class="space-y-4" onSubmit={rename}>
            <FormField label="Name this device">
              <input
                class={formControlClass(nameError)}
                value={name}
                maxLength={80}
                disabled={naming}
                onInput={(event) => setName(event.currentTarget.value)}
              />
            </FormField>
            {nameError && (
              <p class="text-sm text-danger" role="alert">
                Could not save the name. Try again or skip.
              </p>
            )}
            <div class="flex flex-wrap gap-2">
              <Button type="submit" loading={naming} disabled={!name.trim()}>
                Save and continue
              </Button>
              <Button variant="ghost" disabled={naming} onClick={() => setStep('provider')}>
                Skip
              </Button>
            </div>
          </form>
        )}
        {step === 'provider' && <ProviderStep onNext={() => setStep('phone')} />}
        {step === 'phone' && (
          <div class="space-y-4">
            <PairPhoneFlow
              onPaired={() => {
                clearSetup();
                location.assign('/neo');
              }}
            />
            <a
              class="text-sm font-medium text-accent hover:underline"
              href="/neo"
              onClick={clearSetup}
            >
              Skip and open Neo
            </a>
          </div>
        )}
      </div>
    </main>
  );
}
