import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import tls from 'node:tls';
import { coreRequest, embeddedCoreKeys, RelayListStore } from 'hyperneo-relay';

type Stack = {
  ca: string;
  core_key: string;
  core_url: string;
  node_list: string;
  sockets: Record<string, string>;
  token_url: string;
};

export function seedNodeList(stack: Stack, directory: string) {
  const lists = join(directory, 'relay', 'lists');
  mkdirSync(lists, { recursive: true });
  writeFileSync(join(lists, 'nodes'), Buffer.from(stack.node_list, 'hex'));
}

export function useRelayStack(file: string, run: string) {
  const stack = JSON.parse(readFileSync(file, 'utf8')) as Stack;
  tls.setDefaultCACertificates([stack.ca]);
  (embeddedCoreKeys as Uint8Array[]).splice(0, Infinity, Buffer.from(stack.core_key, 'hex'));
  const Socket = globalThis.WebSocket;
  globalThis.WebSocket = class extends Socket {
    constructor(url: string | URL, options?: string | string[]) {
      const { hostname, port, protocol } = new URL(url);
      const node = protocol === 'wss:' && hostname === '127.0.0.1' && stack.sockets[port];
      super(node || url, options);
    }
  };
  const store = new RelayListStore(join(run, 'fetch-lists'), { coreUrl: stack.core_url });
  store.updateNodes(Buffer.from(stack.node_list, 'hex'));
  const counts = { registrations: 0 };
  globalThis.fetch = new Proxy(globalThis.fetch, {
    async apply(target, receiver, args) {
      const [url, init] = args as [URL, RequestInit | undefined];
      if (!(url instanceof URL) || url.origin !== stack.core_url)
        return Reflect.apply(target, receiver, args);
      if (url.pathname === '/v1/endpoints') counts.registrations++;
      const body = Buffer.from(String(init?.body ?? ''));
      const headers = Object.fromEntries(new Headers(init?.headers));
      const reply = await coreRequest(store, {
        method: init?.method,
        path: url.pathname,
        headers: { ...headers, 'content-length': String(body.length) },
        body,
      });
      return new Response(new Uint8Array(reply.body), { status: reply.status });
    },
  });
  return { stack, counts };
}
const { VERIFY_RELAY_STACK, HYPERNEO_DATA_DIR } = process.env;
if (VERIFY_RELAY_STACK && HYPERNEO_DATA_DIR) useRelayStack(VERIFY_RELAY_STACK, HYPERNEO_DATA_DIR);

export type RelayStack = ReturnType<typeof useRelayStack>['stack'];
