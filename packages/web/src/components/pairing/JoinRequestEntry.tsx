import { useEffect, useState } from 'preact/hooks';
import { Button } from '../ui/Button.tsx';
import { FormField, formControlClass } from '../ui/FormField.tsx';
import {
  approveJoinRequest,
  timeLeft,
  type JoinApproveOutcome,
  type JoinRequest,
} from './join-approve-client.ts';

const OUTCOME_TEXT: Record<JoinApproveOutcome, string> = {
  approved:
    'Approved. A new browser signs in on its own. On a new phone, tap Open before its time runs out.',
  denied: 'Wrong code, so the request was denied. The new browser can ask again.',
  gone: 'This request is no longer waiting. Ask the new browser to request again.',
  not_paired: 'This device may not approve. Use a paired browser or phone.',
  failed: 'Could not approve. Check the connection and try again.',
};

export function JoinRequestEntry({ request }: { request: JoinRequest }) {
  const [now, setNow] = useState(Date.now());
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<JoinApproveOutcome | null>(null);

  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, []);

  const approve = async (event: Event) => {
    event.preventDefault();
    setBusy(true);
    const result = await approveJoinRequest(request.requestId, code);
    setOutcome(result);
    setBusy(false);
  };

  return (
    <form class="space-y-3 rounded-lg border border-line p-3" onSubmit={approve}>
      <dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
        <dt class="text-fg-muted">Browser</dt>
        <dd>{request.browser}</dd>
        <dt class="text-fg-muted">Address</dt>
        <dd>{request.address}</dd>
        <dt class="text-fg-muted">Time</dt>
        <dd>{timeLeft(request.expiresAt, now)}</dd>
      </dl>
      {outcome && outcome !== 'failed' ? (
        <p class="text-sm" role="status">
          {OUTCOME_TEXT[outcome]}
        </p>
      ) : (
        <>
          {outcome === 'failed' && (
            <p class="text-sm text-danger" role="alert">
              {OUTCOME_TEXT.failed}
            </p>
          )}
          <FormField label="Code shown on the new browser">
            <input
              class={formControlClass(false)}
              value={code}
              maxLength={4}
              autoComplete="off"
              autoCapitalize="characters"
              disabled={busy}
              onInput={(event) => setCode(event.currentTarget.value.toUpperCase())}
            />
          </FormField>
          <p class="text-xs text-fg-muted">
            Type the four letters on the browser you are setting up right now.
          </p>
          <Button type="submit" loading={busy} disabled={code.length !== 4}>
            Approve
          </Button>
        </>
      )}
    </form>
  );
}
