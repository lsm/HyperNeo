export const VIDEO_MAX_BYTES = 100 * 1024 * 1024;
export const VIDEO_HEADER_BYTES = 1024;

export function videoExtension(path: string) {
  const extension = path.split('.').at(-1)?.toLowerCase();
  return extension === 'mp4' || extension === 'mov' ? extension : null;
}

function containerBrands(bytes: Uint8Array) {
  const head = bytes.subarray(0, VIDEO_HEADER_BYTES);
  if (head.length < 16) return null;
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const size = view.getUint32(0);
  if (size < 16 || size > head.length || size % 4 !== 0) return null;
  const tag = (offset: number) => String.fromCharCode(...head.subarray(offset, offset + 4));
  if (tag(4) !== 'ftyp') return null;
  const brands = [tag(8)];
  for (let offset = 16; offset < size; offset += 4) brands.push(tag(offset));
  return brands;
}

export function audioExtension(path: string) {
  const extension = path.split('.').at(-1)?.toLowerCase();
  return extension === 'wav' || extension === 'm4a' ? extension : null;
}

export function matchingLiveMediaType(bytes: Uint8Array, path: string) {
  switch (audioExtension(path)) {
    case 'wav':
      return bytes.length >= 20 &&
        String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' &&
        String.fromCharCode(...bytes.subarray(8, 12)) === 'WAVE'
        ? 'audio/wav'
        : null;
    case 'm4a':
      if (containerBrands(bytes)?.includes('M4A ')) return 'audio/mp4';
      return videoContainerType(bytes) === 'video/mp4' ? 'video/mp4' : null;
    default:
      return matchingVideoType(bytes, path);
  }
}

export function videoContainerType(bytes: Uint8Array): 'video/mp4' | 'video/quicktime' | null {
  const brands = containerBrands(bytes);
  if (!brands) return null;
  if (brands.includes('qt  ')) return 'video/quicktime';
  return brands.some((brand) => /^(?:mp4[12]|isom|iso[2-9]|avc1|M4V )$/.test(brand))
    ? 'video/mp4'
    : null;
}

export function matchingVideoType(bytes: Uint8Array, path: string) {
  return videoExtension(path) ? videoContainerType(bytes) : null;
}
