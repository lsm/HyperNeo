import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const statePath = process.env.SYNTHETIC_GITHUB_STATE!;
const logPath = `${statePath}.requests`;
const realFetch = globalThis.fetch;

const readHook = () =>
  existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : null;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'X-RateLimit-Remaining': '4900' },
  });

globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname !== 'api.github.com') return realFetch(input, init);
  const method = init?.method ?? 'GET';
  appendFileSync(logPath, `${method} ${url.pathname}\n`);
  if (url.pathname === '/user') return json({ login: 'synthetic-self' });
  if (/\/commits\/[^/]+\/pulls$/.test(url.pathname)) {
    const sha = url.pathname.split('/').at(-2);
    return json([{ number: 7, state: 'open', head: { sha } }]);
  }
  if (/\/hooks(\/\d+)?$/.test(url.pathname)) {
    if (method === 'DELETE') {
      writeFileSync(statePath, 'null');
      return new Response(null, { status: 204 });
    }
    if (method === 'POST' || method === 'PATCH') {
      const hook = { id: 41, ...JSON.parse(String(init?.body)) };
      writeFileSync(statePath, JSON.stringify(hook));
      return json(hook, method === 'POST' ? 201 : 200);
    }
    const hook = readHook();
    return hook ? json(hook) : json({ message: 'Not Found' }, 404);
  }
  return json([]);
}, realFetch);
