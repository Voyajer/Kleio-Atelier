import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: [
      'packages/*/src/**/*.test.ts',
      'packages/*/src/**/*.test.tsx',
      'apps/*/src/**/*.test.ts',
      'apps/*/src/**/*.test.tsx',
      // The e2e fake server is a tool, not app code, but its stream shape is
      // the evidence the end-to-end check rests on, so it is tested too.
      'scripts/**/*.test.ts',
    ],
    exclude: ['**/dist/**', '**/node_modules/**'],
    environment: 'node',
    reporters: ['default'],
    coverage: {
      enabled: false,
    },
  },
});
