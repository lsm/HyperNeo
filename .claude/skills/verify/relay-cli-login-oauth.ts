const { VERIFY_ACCOUNT_TOKEN } = process.env;
const target = globalThis.fetch;
globalThis.fetch = new Proxy(target, {
  apply(fetch, receiver, args) {
    const [url] = args;
    if (!VERIFY_ACCOUNT_TOKEN || !(url instanceof URL) || !url.pathname.startsWith('/oauth/'))
      return Reflect.apply(fetch, receiver, args);
    const reply =
      url.pathname === '/oauth/device/code'
        ? {
            device_code: 'proof-device',
            user_code: 'PROO-FONE',
            verification_uri: new URL('/oauth/device', url).href,
            expires_in: 30,
            interval: 1,
          }
        : { access_token: VERIFY_ACCOUNT_TOKEN, token_type: 'Bearer', expires_in: 1 };
    return Promise.resolve(Response.json(reply));
  },
});
