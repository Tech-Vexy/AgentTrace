import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@agenttrace/core": path.resolve(__dirname, "packages/core/src/index.ts"),
      "@agenttrace/privacy": path.resolve(__dirname, "packages/privacy/src/index.ts"),
      "@agenttrace/exporter-sentry": path.resolve(__dirname, "packages/exporters/sentry/src/index.ts"),
      "@agenttrace/exporter-otlp": path.resolve(__dirname, "packages/exporters/otlp/src/index.ts"),
      "@agenttrace/queue": path.resolve(__dirname, "packages/queue/src/index.ts"),
      "@agenttrace/adapter-claude-code": path.resolve(__dirname, "packages/adapters/claude-code/src/index.ts"),
      "@agenttrace/adapter-cursor": path.resolve(__dirname, "packages/adapters/cursor/src/index.ts"),
      "@agenttrace/adapter-codex": path.resolve(__dirname, "packages/adapters/codex/src/index.ts"),
      "@agenttrace/daemon": path.resolve(__dirname, "packages/daemon/src/index.ts"),
      "@agenttrace/cli": path.resolve(__dirname, "packages/cli/src/index.ts"),
    },
  },
  test: {
    globals: false,
    environment: "node",
    include: ["tests/**/*.test.ts", "packages/**/*.test.ts"],
  },
});
