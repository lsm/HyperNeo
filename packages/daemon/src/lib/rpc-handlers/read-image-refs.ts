import { neoImageSize } from '../neo/image-size.ts';
import { isRecord } from '../record.ts';
import { decodedBytes } from './message-image-link.ts';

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

export function readImageRefs(message: Json): ReadImageRef[] {
  const inner = message.message;
  const content = isRecord(inner) && Array.isArray(inner.content) ? inner.content : [];
  const structured = structuredImage(message.tool_use_result);
  return content.flatMap((block) => {
    if (!isRecord(block) || block.type !== 'tool_result' || typeof block.tool_use_id !== 'string')
      return [];
    const toolUseId = block.tool_use_id;
    return imagesOf(block, content.length === 1 ? structured : null).map(
      ({ mediaType, data }, index) => {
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
      }
    );
  });
}

export function captureReadImages<T extends Json>(message: T): T & { readImages?: ReadImageRef[] } {
  const readImages = readImageRefs(message);
  return readImages.length ? { ...message, readImages } : message;
}
