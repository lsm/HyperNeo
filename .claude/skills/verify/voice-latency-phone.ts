import assert from 'node:assert/strict';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const [port, transcript] = process.argv.slice(2);
assert(port && transcript, 'usage: voice-latency-phone.ts <port> <transcript-session-id>');
assert(process.env.HYPERNEO_DATA_DIR, 'set HYPERNEO_DATA_DIR to the isolated run');
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  createSocket: createLocalSocket,
  url: `ws://127.0.0.1:${port}/ws`,
  autoReconnect: false,
});
hub.registerTransport(transport);
await transport.initialize();
const call = <T>(method: string, data: unknown) => hub.request<T>(method, data);
const op = <T>(name: string, input: unknown) => call<T>('operation.invoke', { name, input });

const health = await call<{ status: string }>('system.health', {});
assert.equal(health.status, 'ok');
const { streamId } = await call<{ streamId: string }>('voice.stream.start', {
  encoding: 'pcm16',
  sampleRate: 16_000,
});
await call('voice.stream.chunk', { streamId, audioBase64: Buffer.alloc(3200).toString('base64') });
const stopped = await call<{ via: string; text: string }>('voice.stream.stop', { streamId });
assert.equal(stopped.via, 'streaming');

const { sessionId } = await op<{ sessionId: string }>('neo.open', {});
let bytes = 0;
let ended = false;
hub.onEvent('neo.speech', (event: { type: string; pcm?: string }) => {
  if (event.type === 'audio') bytes += Buffer.from(event.pcm ?? '', 'base64').length;
  if (event.type === 'end') ended = true;
});
assert((await op<{ ok: boolean }>('neo.speech.listen', { sessionId, enabled: true, audio: true })).ok);
const sent = await op<{ ok: boolean }>('neo.message.send', {
  sessionId,
  requestId: crypto.randomUUID(),
  content: 'Synthetic latency message',
});
assert(sent.ok);
const loaded = await call('message.sdkMessages', { sessionId: transcript, limit: 500 });
const transcriptBytes = JSON.stringify(loaded).length;
for (let i = 0; i < 600 && !ended; i++) await new Promise((done) => setTimeout(done, 100));

assert(ended, 'the spoken reply did not end');
assert.equal(bytes, 60 * 24_000 * 2);
assert(transcriptBytes > 2 * 1024 * 1024, `transcript was ${transcriptBytes} bytes`);
process.stdout.write(
  `${JSON.stringify({ health: health.status, heard: stopped.text, replyBytes: bytes, transcriptBytes })}\n`
);
await transport.close();
hub.cleanup();
