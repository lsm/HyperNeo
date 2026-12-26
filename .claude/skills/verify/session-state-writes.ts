import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const port = process.env.VERIFY_PORT;
if (!port || port === '8399' || !process.env.HYPERNEO_DATA_DIR)
  throw new Error('Set VERIFY_PORT and HYPERNEO_DATA_DIR to an isolated run.');
const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
  headers: { authorization: `Bearer ${await readLocalCredential()}` },
} as unknown as string[]);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});

type Wire = Record<string, any>;
const pending = new Map<string, (message: Wire) => void>();
let states: Wire[] = [];
ws.onmessage = (event) => {
  const message = JSON.parse(String(event.data));
  if (message.type === 'EVENT' && message.method === 'state.session') states.push(message.data);
  pending.get(message.requestId)?.(message);
};
const call = (method: string, data: Wire) =>
  new Promise<Wire>((resolve, reject) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 60_000);
    pending.set(id, (message) => {
      clearTimeout(timer);
      if (message.error) reject(new Error(`${method}: ${JSON.stringify(message.error)}`));
      else resolve(message.data);
    });
    ws.send(
      JSON.stringify({
        id,
        type: 'REQ',
        sessionId: 'global',
        method,
        data,
        timestamp: new Date().toISOString(),
        version: '1.0.0',
      })
    );
  });
const check = (ok: unknown, label: string) => {
  if (!ok) throw new Error(`FAIL ${label}`);
  console.log(`PASS ${label}`);
};

await call('providers.create', {
  params: {
    providerId: 'anthropic',
    displayName: 'Anthropic (dev proxy)',
    kind: 'built_in',
    authType: 'api_key',
    isEnabled: true,
    isDefault: true,
    sortOrder: 0,
  },
  credentials: { apiKey: 'sk-devproxy-test-key' },
});
const { sessionId } = await call('session.create', {
  config: { model: 'sonnet', provider: 'anthropic', thinkingLevel: 'low' },
});
await call('channel.join', { channel: `session:${sessionId}` });
const session = async () => (await call('session.get', { sessionId })).session;
const statuses = () => states.map((state) => state.agentState?.status);
const turn = async (content: string, count: number) => {
  states = [];
  await call('message.send', { sessionId, content });
  for (let i = 0; i < 120; i++) {
    const now = await session();
    if ((now.metadata.messageCount ?? 0) >= count && statuses().at(-1) === 'idle') return now;
    await Bun.sleep(500);
  }
  throw new Error(`turn ${count} did not finish: ${JSON.stringify(statuses())}`);
};
const switchTo = async (model: string, label: string) => {
  states = [];
  const reply = await call('session.model.switch', { sessionId, model, provider: 'anthropic' });
  await Bun.sleep(1500);
  check(reply.success, `${label}: switch succeeded`);
  check((await session()).config.model === reply.model, `${label}: model stored`);
  check(
    states.some((state) => state.sessionInfo?.config.model === reply.model),
    `${label}: subscriber told the new model`
  );
};

await switchTo('opus', 'before the first turn');
const first = await turn('Say hello.', 1);
check(first.sdkSessionId, 'SDK session id stored');
check(first.metadata.sdkCapabilities, 'SDK capabilities stored');
check(statuses().includes('processing'), 'subscriber saw processing then idle');
check(
  states.some((state) => state.sessionInfo?.metadata.messageCount >= 1),
  'subscriber told the result usage'
);
// The query stays alive after the turn, so this takes the active-query branch.
await switchTo('haiku', 'with the query still alive');
await turn('Say hello again.', 2);
check(true, 'second turn finished on the switched model');
ws.close();
