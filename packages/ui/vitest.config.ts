/// <reference types="vitest" />

import preact from '@preact/preset-vite';
import { resolve } from 'path';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [preact()],

  test: {
    environment: 'happy-dom',
    include: ['src/**/*.{test,spec}.{ts,tsx}', 'tests/**/*.{test,spec}.{ts,tsx}'],
    exclude: ['node_modules', 'dist'],
    globals: true,
  },

  resolve: {
    alias: [
      {
        find: /^@testing-library\/preact$/,
        replacement: resolve(__dirname, 'tests/testing-library.ts'),
      },
    ],
  },
});
