import { defineConfig } from 'vitest/config';

// Copy to vitest.config.ts. The coverage thresholds are a floor that only goes up: set each to
// what the repository measures today (rounded down) and raise it as coverage improves.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', '**/.stryker-tmp/**'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts', 'src/**/*.d.ts', 'src/vendor/**'],
      reporter: ['text-summary', 'lcovonly'],
      thresholds: { lines: 80, branches: 80, functions: 80, statements: 80 },
    },
  },
});
