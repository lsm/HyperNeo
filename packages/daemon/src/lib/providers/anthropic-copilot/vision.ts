import type { CopilotClient } from '@github/copilot-sdk';
import { cachedModelList } from './model-list.js';
import type { BridgeImage } from './prompt.js';

export type VisionFit = { error: string } | { keepFrom: number; limit: number };

export function omittedImageText(limit: number): string {
  return `[earlier image omitted: model accepts at most ${limit} images per request]`;
}

function mediaTypeMatches(supported: string[], mediaType: string): boolean {
  return supported.some((s) => s === mediaType || s === 'image/*' || s === '*/*');
}

export function createVisionGate(client: CopilotClient, now: () => number = Date.now) {
  const models = cachedModelList(client, now);
  return async (model: string, images: readonly BridgeImage[]): Promise<VisionFit> => {
    const all = { keepFrom: 0, limit: images.length };
    if (images.length === 0) return all;
    const info = await models()
      .then((m) => m.get(model))
      .catch(() => undefined);
    if (!info?.capabilities) return all;
    if (!info.capabilities.supports?.vision) {
      return {
        error: `Model '${model}' does not support vision input; image content blocks cannot be sent`,
      };
    }
    const vision = info.capabilities.limits?.vision;
    if (!vision) return all;
    const limit = vision.max_prompt_images;
    const keepFrom = Math.max(0, images.length - limit);
    for (const image of images.slice(keepFrom)) {
      if (!mediaTypeMatches(vision.supported_media_types, image.mediaType)) {
        return {
          error: `Model '${model}' does not support image media type '${image.mediaType}'; supported: ${vision.supported_media_types.join(', ')}`,
        };
      }
      if (image.bytes > vision.max_prompt_image_size) {
        return {
          error: `Image exceeds the per-image size limit for model '${model}': ${image.bytes} bytes > ${vision.max_prompt_image_size} bytes`,
        };
      }
    }
    return { keepFrom, limit };
  };
}
