import { useEffect, useState } from 'preact/hooks';
import { JoinRequestEntry } from './JoinRequestEntry.tsx';
import { readJoinRequests, type JoinRequest } from './join-approve-client.ts';

const POLL_MS = 5000;

export function JoinRequestsCard() {
  const [requests, setRequests] = useState<JoinRequest[]>([]);

  useEffect(() => {
    let active = true;
    const read = () =>
      void readJoinRequests(Date.now()).then((listing) => {
        if (active && listing) setRequests(listing.kind === 'list' ? listing.requests : []);
      });
    read();
    const poll = setInterval(read, POLL_MS);
    return () => {
      active = false;
      clearInterval(poll);
    };
  }, []);

  if (requests.length === 0) return null;
  return (
    <aside
      class="fixed bottom-4 right-4 z-50 max-h-[80vh] w-80 max-w-[calc(100vw-2rem)] space-y-3 overflow-y-auto rounded-xl border border-line bg-surface p-4 shadow-lg"
      aria-labelledby="join-requests-title"
    >
      <h2 id="join-requests-title" class="text-sm font-semibold">
        Browsers asking to join
      </h2>
      {requests.map((request) => (
        <JoinRequestEntry key={request.requestId} request={request} />
      ))}
    </aside>
  );
}
