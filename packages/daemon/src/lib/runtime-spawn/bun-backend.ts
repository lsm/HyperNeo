import type { SpawnFn, SpawnInput, SpawnOptions, SpawnProcess } from './types.ts';

interface BunSubprocess {
  readonly pid: number;
  readonly stdin?: SpawnInput | null;
  readonly stdout: ReadableStream<Uint8Array> | null;
  readonly stderr: ReadableStream<Uint8Array> | null;
  readonly exited: Promise<number>;
  readonly exitCode: number | null;
  kill(signal?: string): void;
}

declare const Bun: {
  spawn(args: string[], options: SpawnOptions): BunSubprocess;
};

export function createBunSpawn(): SpawnFn {
  return (args: string[], options?: SpawnOptions): SpawnProcess => Bun.spawn(args, options ?? {});
}
