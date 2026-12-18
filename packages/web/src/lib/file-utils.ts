const SUPPORTED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;

const MAX_FILE_SIZE = 3.75 * 1024 * 1024;
const MAX_BASE64_SIZE = 5 * 1024 * 1024;

export type SupportedImageType = (typeof SUPPORTED_IMAGE_TYPES)[number];

export async function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const base64 = reader.result as string;
      const base64Data = base64.split(',')[1];

      const base64SizeBytes = base64Data.length;
      if (base64SizeBytes > MAX_BASE64_SIZE) {
        reject(
          new Error(
            `Image base64 size (${formatFileSize(base64SizeBytes)}) exceeds API limit (${formatFileSize(MAX_BASE64_SIZE)}). Please resize the image before uploading.`
          )
        );
        return;
      }

      resolve(base64Data);
    };
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

function isValidImageType(type: string): type is SupportedImageType {
  return SUPPORTED_IMAGE_TYPES.includes(type as SupportedImageType);
}

function isValidFileSize(size: number): boolean {
  return size > 0 && size <= MAX_FILE_SIZE;
}

export function formatFileSize(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${Math.round((bytes / Math.pow(k, i)) * 100) / 100} ${sizes[i]}`;
}

function getMaxFileSizeMB(): number {
  return Math.floor((MAX_FILE_SIZE / (1024 * 1024)) * 100) / 100;
}

export function isOverImageLimit(file: File): boolean {
  return file.size > MAX_FILE_SIZE;
}

function gifFrameCount(bytes: Uint8Array): number {
  const skipBlocks = (at: number) => {
    let i = at;
    while (i < bytes.length && bytes[i] !== 0) i += bytes[i] + 1;
    return i + 1;
  };
  let i = 13;
  if (bytes[10] & 0x80) i += 3 * 2 ** ((bytes[10] & 7) + 1);
  let frames = 0;
  while (i < bytes.length && bytes[i] !== 0x3b) {
    if (bytes[i] === 0x21) {
      i = skipBlocks(i + 2);
    } else if (bytes[i] === 0x2c) {
      frames++;
      if (frames > 1) break;
      const flags = bytes[i + 9];
      i += 10;
      if (flags & 0x80) i += 3 * 2 ** ((flags & 7) + 1);
      i = skipBlocks(i + 1);
    } else {
      break;
    }
  }
  return frames;
}

async function pngIsAnimated(file: File): Promise<boolean> {
  for (let at = 8; at + 8 <= file.size; ) {
    const header = new DataView(await file.slice(at, at + 8).arrayBuffer());
    if (header.byteLength < 8) return false;
    const type = String.fromCharCode(...new Uint8Array(header.buffer));
    const name = type.slice(4);
    if (name === 'acTL') return true;
    if (name === 'IDAT') return false;
    at += header.getUint32(0) + 12;
  }
  return false;
}

export async function isAnimatedImage(file: File): Promise<boolean> {
  if (file.type === 'image/gif') return gifFrameCount(new Uint8Array(await file.arrayBuffer())) > 1;
  const head = new Uint8Array(await file.slice(0, 64 * 1024).arrayBuffer());
  if (file.type === 'image/webp')
    return String.fromCharCode(...head.subarray(12, 16)) === 'VP8X' && (head[20] & 0x02) !== 0;
  return pngIsAnimated(file);
}

function canvasBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
}

export async function shrinkImage(file: File): Promise<File | null> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return null;
  }
  try {
    let scale = Math.min(1, Math.sqrt(MAX_FILE_SIZE / file.size) * 1.2);
    for (let attempt = 0; attempt < 6; attempt++, scale *= 0.75) {
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext('2d');
      if (!context) return null;
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const blob = await canvasBlob(canvas, 0.85);
      if (blob && blob.size > 0 && blob.size <= MAX_FILE_SIZE) {
        const name = file.name.replace(/\.[^./\\]+$/, '') || 'image';
        return new File([blob], `${name}.jpg`, { type: 'image/jpeg' });
      }
    }
    return null;
  } finally {
    bitmap.close();
  }
}

export function validateImageType(file: File): string | null {
  return isValidImageType(file.type) ? null : `Only images are supported (PNG, JPEG, GIF, WebP)`;
}

export function validateImageFile(file: File): string | null {
  const typeError = validateImageType(file);
  if (typeError) return typeError;

  if (!isValidFileSize(file.size)) {
    return `Image must be under ${getMaxFileSizeMB()}MB`;
  }

  return null;
}

export function extractImagesFromClipboard(items: DataTransferItemList): File[] {
  const imageFiles: File[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.kind === 'file' && SUPPORTED_IMAGE_TYPES.includes(item.type as SupportedImageType)) {
      const file = item.getAsFile();
      if (file) {
        imageFiles.push(file);
      }
    }
  }
  return imageFiles;
}
