import { useEffect, useState } from 'preact/hooks';
import { JoinRequestEntry } from './JoinRequestEntry.tsx';
import { readJoinRequests, type JoinListing } from './join-approve-client.ts';

export function JoinApprovePage() {
  const [requestId] = useState(() => location.hash.slice(1));
  const [listing, setListing] = useState<JoinListing | null | undefined>(undefined);

  useEffect(() => {
    void readJoinRequests(Date.now()).then(setListing);
  }, []);

  const request =
    listing?.kind === 'list' ? listing.requests.find((r) => r.requestId === requestId) : undefined;
  let notice: string | null = null;
  if (listing === null) notice = 'Could not read the request. Check the connection and reload.';
  else if (listing?.kind === 'not_paired')
    notice = `This device is not paired on ${location.host}. Approve from the card on a paired browser, or run hyperneo devices approve on the daemon's machine.`;
  else if (listing?.kind === 'refused')
    notice = `HyperNeo refuses join approvals on ${location.host}. Open it on its HTTPS address or on the daemon's machine.`;
  else if (listing && !request)
    notice = 'This request is no longer waiting. Ask the new browser to request again.';

  return (
    <main class="flex min-h-screen items-center justify-center bg-bg px-4 py-6 text-fg">
      <div class="w-full max-w-md space-y-4 rounded-lg border border-line bg-surface p-6">
        <h1 class="text-lg font-semibold">Approve a new browser</h1>
        {listing === undefined && (
          <p class="text-sm text-fg-muted" role="status">
            Reading the request…
          </p>
        )}
        {notice && (
          <p class="text-sm" role="alert">
            {notice}
          </p>
        )}
        {request && <JoinRequestEntry request={request} />}
      </div>
    </main>
  );
}
