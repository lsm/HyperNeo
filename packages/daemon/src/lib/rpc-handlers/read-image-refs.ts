import { neoImageSize } from '../neo/image-size.ts';
import { isRecord } from '../record.ts';
import { decodedBytes, SERVED_MEDIA_TYPES } from './message-image-link.ts';

type Json = Record<string, unknown>;
type Pixels = { mediaType: string; data: string };

export type ReadImageRef = {
  id: string;
  toolUseId: string;
  index: number;
  mediaType: string;
  bytes: number;
  width: number | null;
  height: number | null;
};

function imageData(block: unknown): Pixels | null {
  if (!isRecord(block) || block.type !== 'image' || !isRecord(block.source)) return null;
  const { media_type: mediaType, data } = block.source;
  return typeof mediaType === 'string' && typeof data === 'string' ? { mediaType, data } : null;
}

function structuredImage(result: unknown): Pixels | null {
  const file = isRecord(result) && result.type === 'image' ? result.file : null;
  return isRecord(file) && typeof file.base64 === 'string'
    ? { mediaType: typeof file.type === 'string' ? file.type : 'image/png', data: file.base64 }
    : null;
}

function imagesOf(block: Json, structured: Pixels | null): Pixels[] {
  const nested = Array.isArray(block.content) ? block.content.map(imageData) : [];
  const found = nested.filter((image): image is Pixels => !!image);
  return found.length || !structured ? found : [structured];
}

function readImageGroups(message: Json): { toolUseId: string; images: Pixels[] }[] {
  const inner = message.message;
  const content = isRecord(inner) && Array.isArray(inner.content) ? inner.content : [];
  const structured = structuredImage(message.tool_use_result);
  return content.flatMap((block) =>
    !isRecord(block) || block.type !== 'tool_result' || typeof block.tool_use_id !== 'string'
      ? []
      : [
          {
            toolUseId: block.tool_use_id,
            images: imagesOf(block, content.length === 1 ? structured : null),
          },
        ]
  );
}

export function readImageRefs(message: Json): ReadImageRef[] {
  return readImageGroups(message).flatMap(({ toolUseId, images }) =>
    images.map(({ mediaType, data }, index) => {
      const size = neoImageSize(data);
      return {
        id: `read:${toolUseId}:${index}`,
        toolUseId,
        index,
        mediaType,
        bytes: decodedBytes(data),
        width: size?.width ?? null,
        height: size?.height ?? null,
      };
    })
  );
}

export function readImageAt(message: unknown, toolUseId: string, index: number): Pixels | null {
  const group = isRecord(message)
    ? readImageGroups(message).find((entry) => entry.toolUseId === toolUseId)
    : undefined;
  const image = group?.images[index];
  return image && SERVED_MEDIA_TYPES.includes(image.mediaType) ? image : null;
}

export function captureReadImages<T extends Json>(message: T): T & { readImages?: ReadImageRef[] } {
  const readImages = readImageRefs(message);
  return readImages.length ? { ...message, readImages } : message;
}
