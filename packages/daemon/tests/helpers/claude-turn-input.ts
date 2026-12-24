import type { SpawnInput } from '../../src/lib/runtime-spawn/types';

export function turnInput(take: (message: string) => unknown): SpawnInput {
  return {
    write: (line) => {
      const entry = JSON.parse(String(line));
      if (entry.type === 'user') take(entry.message.content);
    },
    end: () => {},
  };
}
