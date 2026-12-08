import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: ['src/testing/global-setup.ts'],
    // Pulling images and starting containers on a cold machine can take a while.
    hookTimeout: 180_000,
    testTimeout: 30_000,
  },
});
