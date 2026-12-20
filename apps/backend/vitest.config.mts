import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    hookTimeout: 20000,
    // The integration tests upload placeholder bytes (not real images) and exercise unrelated
    // behaviour; the gate has its own unit tests in tests/imageGuard.test.ts.
    env: { IMAGE_GATE_ENABLED: 'false' },
  },
});
