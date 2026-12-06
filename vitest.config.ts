import { defineConfig } from 'vitest/config';

export default defineConfig({
  // testTimeout: Testcontainers-backed tests exceed the 5s default when the host runs many containers at once.
  test: { include: ['src/**/*.test.ts'], hookTimeout: 120_000, testTimeout: 30_000 },
});
