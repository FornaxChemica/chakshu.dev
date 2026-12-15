import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    exclude: ["tests/durable-object/**", "node_modules/**"],
    environment: "node",
    reporters: ["default"],
  },
});
