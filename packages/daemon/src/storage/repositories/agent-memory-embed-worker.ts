import {
  prefetchAgentMemoryEmbeddingModel,
  TransformersAgentMemoryEmbedder,
} from './agent-memory-transformers.ts';

type EmbedRequest = { kind: 'query' | 'passage'; text: string };
type EmbedResponse =
  | { ready: true }
  | { loadError: string; retryable?: boolean }
  | { vector: ArrayBuffer }
  | { error: string };
const embedder = new TransformersAgentMemoryEmbedder();
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const send = (response: EmbedResponse) => process.send?.(response);
if (!process.send) throw new Error('The embedding process requires an IPC channel');
process.once('disconnect', () => process.exit(0));

prefetchAgentMemoryEmbeddingModel()
  .then(() => embedder.load())
  .then(
    () => send({ ready: true }),
    (err) =>
      send({
        loadError: message(err),
        retryable: !(err instanceof Error && 'retryable' in err && err.retryable === false),
      })
  );

process.on('message', async (data: EmbedRequest) => {
  try {
    const vector = Float32Array.from(
      await (data.kind === 'query'
        ? embedder.embedQuery(data.text)
        : embedder.embedPassage(data.text))
    );
    send({ vector: vector.buffer });
  } catch (err) {
    send({ error: message(err) });
  }
});
