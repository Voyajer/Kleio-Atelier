import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: [
      'packages/*/src/**/*.test.ts',
      'packages/*/src/**/*.test.tsx',
      'apps/*/src/**/*.test.ts',
      'apps/*/src/**/*.test.tsx',
    ],
    exclude: ['**/dist/**', '**/node_modules/**'],
    environment: 'node',
    reporters: ['default'],
    coverage: {
      enabled: false,
    },
  },
});
