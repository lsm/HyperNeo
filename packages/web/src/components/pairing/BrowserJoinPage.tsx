import { useEffect, useRef, useState } from 'preact/hooks';
import qrcode from 'qrcode-generator';
import { Button } from '../ui/Button.tsx';
import { joinBrowser, makeJoinKey } from './browser-join-client.ts';
import { timeLeft } from './join-approve-client.ts';

const HTTPS_NOTICE =
  "Open HyperNeo on its HTTPS address. With terminal access to the daemon's machine, run hyperneo open --print and open the link through an SSH port forward.";
const OLD_BROWSER =
  "This browser is too old to request to join. Run hyperneo open --print on the daemon's machine to get a sign-in link.";
const NOTICES = {
  expired: 'This request expired.',
  denied: 'This request was denied.',
  cancelled: 'This request was cancelled.',
  first_device: "Run hyperneo open on the daemon's machine to finish setup.",
  transport_refused: HTTPS_NOTICE,
  busy: 'Too many browsers are waiting. Try again after a request expires.',
  failed: 'Could not join. Check your connection and try again.',
};

function approvalQr(origin: string, requestId: string) {
  const qr = qrcode(0, 'M');
  qr.addData(`${origin}/join/approve#${requestId}`);
  qr.make();
  return qr.createDataURL(5);
}

export function BrowserJoinPage({ setupNotice }: { setupNotice?: string }) {
  const { hostname, protocol, origin, pathname } = location;
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(hostname);
  const transportAllowed = protocol === 'https:' || loopback;
  const firstKey = useRef<CryptoKeyPair | null>(null);
  const current = useRef<AbortController | null>(null);
  const [supported, setSupported] = useState<boolean | null>(null);
  const [outcome, setOutcome] = useState<keyof typeof NOTICES | null>(null);
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState<{ code: string; deadline: number; qr: string } | null>(
    null
  );
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    if (!transportAllowed) return;
    let mounted = true;
    void Promise.resolve()
      .then(makeJoinKey)
      .then((key) => {
        if (!mounted) return;
        firstKey.current = key;
        setSupported(true);
      })
      .catch(() => {
        if (mounted) setSupported(false);
      });
    return () => {
      mounted = false;
      current.current?.abort();
      current.current = null;
    };
  }, [transportAllowed]);

  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [waiting]);

  const ask = async () => {
    if (current.current) return;
    const controller = new AbortController();
    current.current = controller;
    setOutcome(null);
    setBusy(true);
    const result = await Promise.resolve()
      .then(async () => {
        const key = firstKey.current ?? (await makeJoinKey());
        firstKey.current = null;
        return joinBrowser(key, controller, ({ requestId, matchCode, deadline }) => {
          setNow(Date.now());
          setWaiting({
            code: matchCode,
            deadline,
            qr: loopback ? '' : approvalQr(origin, requestId),
          });
        });
      })
      .catch(() => 'failed' as const);
    if (current.current !== controller) return;
    if (result === 'paired') {
      if (pathname === '/pair') location.replace('/');
      else location.reload();
      return;
    }
    current.current = null;
    setWaiting(null);
    setBusy(false);
    setOutcome(result);
  };

  const notice = !transportAllowed
    ? HTTPS_NOTICE
    : supported === false
      ? OLD_BROWSER
      : outcome && NOTICES[outcome];

  return (
    <main class="flex min-h-screen items-center justify-center bg-bg px-4 py-6 text-fg">
      <div class="w-full max-w-md space-y-4 rounded-lg border border-line bg-surface p-6">
        <h1 class="text-lg font-semibold">Join HyperNeo</h1>
        {waiting ? (
          <>
            <p class="text-sm text-fg-muted">
              {waiting.qr &&
                'Scan with a paired phone or open the approval card on a paired browser. '}
              {waiting.qr
                ? 'Enter this match code there'
                : 'Enter this match code on a paired device'}{' '}
              or run <code>hyperneo devices approve</code> on the daemon’s machine.
            </p>
            <p class="text-center font-mono text-4xl font-semibold tracking-widest">
              {waiting.code}
            </p>
            {waiting.qr && (
              <img
                class="mx-auto max-w-full"
                src={waiting.qr}
                alt="Scan with a paired phone to open this approval request"
              />
            )}
            <p class="text-center text-sm text-fg-muted">
              <time>{timeLeft(waiting.deadline, now)}</time>
            </p>
          </>
        ) : (
          <>
            {setupNotice && !busy && !outcome && <p>{setupNotice}</p>}
            {notice && <p role="status">{notice}</p>}
            {supported && outcome !== 'transport_refused' && (
              <Button fullWidth loading={busy} onClick={() => void ask()}>
                {outcome ? 'Request again' : 'Request to join'}
              </Button>
            )}
            <a class="text-sm font-medium text-accent hover:underline" href="/pair?code">
              Use a pairing code
            </a>
          </>
        )}
      </div>
    </main>
  );
}
