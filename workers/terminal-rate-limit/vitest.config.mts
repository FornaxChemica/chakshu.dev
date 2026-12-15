import path from "node:path";
import { fileURLToPath } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export default defineConfig({
  root,
  plugins: [
    cloudflareTest({
      wrangler: {
        configPath: path.join(
          root,
          "workers/terminal-rate-limit/wrangler.jsonc"
        ),
      },
    }),
  ],
  test: {
    dir: path.join(root, "tests/durable-object"),
    include: ["**/*.test.ts"],
    reporters: ["default"],
  },
});
