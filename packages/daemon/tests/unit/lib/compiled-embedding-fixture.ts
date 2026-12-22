import {
  MODEL_ID,
  TransformersAgentMemoryEmbedder,
} from '../../../src/storage/repositories/agent-memory-transformers.ts';
import { loadRecoveredEmbedding } from '../../../src/storage/repositories/embedding-assets.ts';

const vector =
  process.platform === 'darwin'
    ? await new TransformersAgentMemoryEmbedder().embedQuery('lunar geology')
    : await (await loadRecoveredEmbedding(process.argv[2], MODEL_ID))('lunar geology');
console.log(JSON.stringify({ dimensions: vector.length, norm: Math.hypot(...vector) }));
