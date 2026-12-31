const send = (data: object) => process.send?.(data);

const load = process.env.FAKE_EMBED_LOAD ?? '';
let inFlight = 0;

if (load === 'missing-native')
  send({
    loadError: "Cannot find module '../bin/napi-v6/darwin/x64/onnxruntime_binding.node'",
  });
else if (load === 'fail') send({ loadError: 'model files missing' });
else setTimeout(() => send({ ready: true }), load === 'slow' ? 400 : 0);

process.on('message', async (data: { text: string }) => {
  if (data.text === 'hang') return;
  if (data.text === 'crash') throw new Error('fake embedder crashed');
  if (data.text === 'refuse') return send({ error: 'model unavailable' });
  inFlight += 1;
  await new Promise((resolve) => setTimeout(resolve, 10));
  const vector = Float32Array.from([data.text.length, 0.1, -0.3333333, inFlight]);
  inFlight -= 1;
  send({ vector: vector.buffer });
});
