import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    testTimeout: 8000,
    coverage: { include: ['src/**'], reporter: ['text', 'lcov'] },
  },
});
