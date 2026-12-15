import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { lingui } from "@lingui/vite-plugin";
import { config } from "dotenv";
import { configDefaults, defineConfig } from "vitest/config";
import tsconfigPaths from "vite-tsconfig-paths";

const require = createRequire(import.meta.url);
const zodV4CorePath = require.resolve("zod/v4/core");
// apps/web and apps/worker can resolve different physical copies of these
// packages (pnpm peer graphs). Alias them so vi.mock("bullmq"|"ioredis")
// applies to both the web dispatch path and the worker runtime.
const bullmqPath = require.resolve("bullmq");
const ioredisPath = require.resolve("ioredis");
const isE2E = process.env.RUN_E2E_FLOW_TESTS === "true";
const databaseUrl = process.env.DATABASE_URL;
const envFile = isE2E ? "./.env.e2e" : "./.env.test";
const env = existsSync(envFile) ? config({ path: envFile }).parsed : undefined;

// Prisma prefers preview URLs while pg fixtures use DATABASE_URL directly.
if (process.env.RUN_DB_TESTS === "true") {
  if (
    !databaseUrl ||
    [
      process.env.PREVIEW_DATABASE_URL,
      env?.PREVIEW_DATABASE_URL,
      env?.DATABASE_URL,
    ].some((url) => url !== undefined && url !== databaseUrl)
  ) {
    throw new Error(
      "Set DATABASE_URL explicitly for database tests and remove conflicting DATABASE_URL or PREVIEW_DATABASE_URL values from the environment and test env file.",
    );
  }
}

export default defineConfig({
  plugins: [tsconfigPaths(), lingui({ macroTransform: true })],
  // Vitest runs outside Next, so it must compile JSX instead of inheriting
  // Next's tsconfig `jsx: "preserve"` setting.
  esbuild: {
    jsx: "automatic",
  },
  resolve: {
    alias: {
      "zod/v4/core": zodV4CorePath,
      bullmq: bullmqPath,
      ioredis: ioredisPath,
    },
  },
  test: {
    environment: "node",
    // Node 25+ enables its own Web Storage by default, and without a
    // --localstorage-file its global `localStorage` is undefined and shadows
    // jsdom's implementation in jsdom test files.
    execArgv: ["--no-experimental-webstorage"],
    setupFiles: ["./__tests__/setup.ts"],
    exclude: [...configDefaults.exclude, "__tests__/playwright/**"],
    server: {
      deps: {
        inline: [/@hookform\/resolvers/],
      },
    },
    env: {
      ...env,
    },
  },
});
