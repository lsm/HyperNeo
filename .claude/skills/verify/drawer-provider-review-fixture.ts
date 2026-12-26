const loopback = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, options?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') {
      return loopback(input, options);
    }
    if (url.hostname === 'api.kimi.com' || url.hostname === 'api.moonshot.ai') {
      return new Response(null, { status: 401 });
    }
    throw new Error('Unexpected external fetch in drawer proof');
  },
  { preconnect: () => {} }
) as typeof fetch;
