import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Cloudflare Workers repositories: copy to vitest.config.ts. Tests run inside workerd with the
// bindings from wrangler.jsonc. This plugin replaces @cloudflare/vitest-pool-workers, which is
// deprecated and does not support the current Vitest.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Tests must run offline: never reach for real remote bindings.
      remoteBindings: false,
    }),
  ],
  test: {
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**", "**/.stryker-tmp/**"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/**/*.d.ts", "src/vendor/**"],
      reporter: ["text-summary", "lcovonly"],
      thresholds: { lines: 80, branches: 80, functions: 80, statements: 80 },
    },
  },
});
