import path from "node:path";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@launchforge/shared": path.resolve(import.meta.dirname, "../../packages/shared/src/index.ts")
    }
  },
  // Vite's dev server already falls back to index.html for deep links such as
  // /approvals/:id in SPA mode, so no extra history configuration is needed.
  server: {
    port: 5173
  },
  preview: {
    port: 4173
  },
  test: {
    environment: "jsdom",
    setupFiles: "./src/test/setup.ts"
  }
});
