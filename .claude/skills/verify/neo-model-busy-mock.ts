// Anthropic mock that holds a /v1/messages reply carrying the text in $RUN/hold
// while that file exists, so a journey can keep Neo mid-reply. Other calls,
// such as model probes, pass straight through. It also answers the custom
// endpoint's model probe.
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { createMockApiServer } from '../../../packages/daemon/tests/helpers/mock-api-server.ts';

const port = Number(process.argv[2]);
const run = process.argv[3];
if (!port || port === 8399 || !run) throw new Error('usage: neo-model-busy-mock.ts <port> <run-dir>');
const inner = await createMockApiServer({ port: port + 1000 });
await inner.start();
createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (req.method === 'GET' && req.url?.startsWith('/v1/models')) {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'busy-target', type: 'model' }], has_more: false }));
    return;
  }
  const hold = existsSync(`${run}/hold`) ? readFileSync(`${run}/hold`, 'utf8') : '';
  if (hold && req.url?.startsWith('/v1/messages') && Buffer.concat(chunks).includes(hold))
    while (existsSync(`${run}/hold`)) await new Promise((resolve) => setTimeout(resolve, 200));
  const headers = Object.fromEntries(
    Object.entries(req.headers).flatMap(([key, value]) =>
      value === undefined || key === 'host' ? [] : [[key, String(value)]]
    )
  );
  const reply = await fetch(`http://127.0.0.1:${port + 1000}${req.url}`, {
    method: req.method,
    headers,
    body: chunks.length ? Buffer.concat(chunks) : undefined,
  });
  res.statusCode = reply.status;
  reply.headers.forEach((value, key) => {
    if (key !== 'content-length' && key !== 'content-encoding') res.setHeader(key, value);
  });
  res.end(Buffer.from(await reply.arrayBuffer()));
}).listen(port, '127.0.0.1');
await new Promise(() => {});
