import assert from 'node:assert/strict';
import { subscribeToStructuredLogs } from '../../../packages/shared/src/logger.ts';
import { openMeasuredRelaySocket } from '../../../packages/daemon/src/lib/relay/relay-socket-timing.ts';

const messages: unknown[] = [];
subscribeToStructuredLogs(({ module, message, metadata }) => {
  if (module !== 'hyperneo:daemon:relay-socket') return;
  messages.push(message);
  process.stdout.write(`${message} ${metadata?.milliseconds} ms\n`);
});
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch: (request, node) => (node.upgrade(request) ? undefined : new Response(null)),
  websocket: { message() {} },
});
const socket = openMeasuredRelaySocket(`ws://127.0.0.1:${server.port}`);
socket.binaryType = 'arraybuffer';
await Bun.sleep(6_000);
socket.close();
await server.stop(true);
assert.deepEqual(messages, ['relay.socket.open', 'relay.socket.rtt']);
process.exit(0);
