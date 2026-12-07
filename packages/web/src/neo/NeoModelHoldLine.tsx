import type { ModelHold } from '@hyperneo/shared/types/model-hold';
import { ModelHoldLine } from '../components/ModelHoldLine.tsx';
import { useProviderSignIn } from '../components/settings/useProviderSignIn.tsx';

export function NeoModelHoldLine({ hold, class: className }: { hold: ModelHold; class?: string }) {
  const { signIn, pending, error, modal } = useProviderSignIn();
  return (
    <>
      <ModelHoldLine
        hold={hold}
        class={className}
        onSignIn={() => void signIn(hold.provider)}
        signingIn={pending}
      />
      {error && (
        <p role="alert" class="pointer-events-auto text-center text-xs text-danger-soft">
          {error}
        </p>
      )}
      {modal}
    </>
  );
}
