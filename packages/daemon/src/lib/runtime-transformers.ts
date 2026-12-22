import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import superpipe, { type PipelineAPI } from 'superpipe';

type Transformers = typeof import('@huggingface/transformers');

export async function loadTransformersRuntime(): Promise<Transformers> {
  if (process.platform === 'darwin' && import.meta.url.includes('/$bunfs/root/')) {
    const { default: asset } =
      process.arch === 'arm64'
        ? await import('@img/sharp-libvips-darwin-arm64/binary', { with: { type: 'file' } })
        : await import('@img/sharp-libvips-darwin-x64/binary', { with: { type: 'file' } });
    return loadMacTransformers(asset);
  }
  return import('@huggingface/transformers');
}

async function openMacTransformers(bytes: Uint8Array): Promise<Transformers> {
  const { dlopen } = await import('bun:ffi');
  const directory = await mkdtemp(join(tmpdir(), 'hyperneo-vips-'));
  try {
    const file = join(directory, 'libvips.dylib');
    await writeFile(file, bytes);
    const library = dlopen(file, { vips_version: { args: ['i32'], returns: 'i32' } });
    try {
      require('sharp');
      return require('@huggingface/transformers');
    } finally {
      library.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const loadMacTransformers = (superpipe({})('load-mac-transformers') as PipelineAPI)
  .input(['asset'])
  .pipe((asset: string) => readFile(asset), 'asset', 'bytes')
  .pipe(openMacTransformers, 'bytes', 'result')
  .endAsync('result') as (asset: string) => Promise<Transformers>;
