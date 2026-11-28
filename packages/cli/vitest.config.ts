/// <reference types="vitest" />

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

const here = __dirname;

const rawMarkdown = {
  name: 'raw-markdown',
  enforce: 'pre' as const,
  load(id: string) {
    if (id.endsWith('.md')) {
      return `export default ${JSON.stringify(readFileSync(id, 'utf8'))}`;
    }
    return undefined;
  },
};

export default defineConfig({
  plugins: [rawMarkdown],
  test: {
    environment: 'node',
    globals: true,
    fileParallelism: false,
    include: ['tests/**/*.test.ts'],
    exclude: ['node_modules', 'dist'],
    coverage: {
      provider: 'v8',
      reportsDirectory: 'coverage',
      reporter: ['text', 'lcov'],
    },
  },
  resolve: {
    alias: [
      {
        find: /^bun:test$/,
        replacement: resolve(here, '../daemon/tests/bun-test-shim.ts'),
      },
      {
        find: /^@hyperneo\/shared\/(.+)$/,
        replacement: resolve(here, '../shared/src/$1'),
      },
      {
        find: /^@hyperneo\/shared$/,
        replacement: resolve(here, '../shared/src/mod.ts'),
      },
      {
        find: /^@hyperneo\/daemon\/(.+)$/,
        replacement: resolve(here, '../daemon/src/$1'),
      },
      {
        find: /^@hyperneo\/daemon$/,
        replacement: resolve(here, '../daemon/main.ts'),
      },
    ],
  },
});
