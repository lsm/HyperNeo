import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const port = process.env.VERIFY_PORT;
const count = Number(process.argv[2] ?? '10');
if (!port || port === '8399' || !process.env.HYPERNEO_DATA_DIR?.includes('hyperneo-verify.'))
  throw new Error('usage: VERIFY_PORT=<isolated port> HYPERNEO_DATA_DIR=<run>/data bun neo-snapshot-burst-fire.ts [count]');
const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
  headers: { authorization: `Bearer ${await readLocalCredential()}` },
} as unknown as string[]);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});
const ids = Array.from({ length: count }, () => crypto.randomUUID());
const replies = new Map<string, unknown>();
const done = new Promise<void>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('burst timed out')), 60_000);
  ws.onmessage = (event) => {
    const message = JSON.parse(String(event.data));
    const id = message.requestId ?? message.id;
    if (!ids.includes(id)) return;
    replies.set(id, message.error ? { error: message.error } : message.data);
    if (replies.size === count) {
      clearTimeout(timer);
      resolve();
    }
  };
});
ids.forEach((id, index) =>
  ws.send(
    JSON.stringify({
      id,
      type: 'REQ',
      sessionId: 'global',
      method: 'operation.invoke',
      data: { name: 'neo.session.mute', input: { key: 'burst-proof', muted: index % 2 === 0 } },
      timestamp: new Date().toISOString(),
      version: '1.0.0',
    })
  )
);
await done;
ws.close();
const ok = [...replies.values()].filter((reply) => (reply as { ok?: boolean })?.ok === true).length;
console.log(JSON.stringify({ sent: count, ok }));
if (ok !== count) process.exit(1);
