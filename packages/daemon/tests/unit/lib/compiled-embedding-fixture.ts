import {
  MODEL_ID,
  TransformersAgentMemoryEmbedder,
} from '../../../src/storage/repositories/agent-memory-transformers.ts';
import { loadRecoveredEmbedding } from '../../../src/storage/repositories/embedding-assets.ts';

const vector =
  process.platform === 'darwin'
    ? await new TransformersAgentMemoryEmbedder().embedQuery('lunar geology')
    : await (await loadRecoveredEmbedding(process.argv[2], MODEL_ID))('lunar geology');
if (process.platform === 'darwin') {
  const sharp: typeof import('sharp').default = require('sharp');
  const png = await sharp({ create: { width: 1, height: 1, channels: 3, background: 'white' } })
    .png()
    .toBuffer();
  if (!png.length) throw new Error('Sharp produced no image');
  console.log('Sharp encoded a PNG with libvips', sharp.versions.vips);
}
console.log(JSON.stringify({ dimensions: vector.length, norm: Math.hypot(...vector) }));
