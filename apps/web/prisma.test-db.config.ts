import { existsSync, readFileSync } from "node:fs";
import { parse } from "dotenv";
import { defineConfig } from "prisma/config";
import { getTestDatabaseUrl } from "./scripts/test-database-url";

// Never load application .env defaults when preparing a disposable test database.
const testEnv = existsSync(".env.test") ? parse(readFileSync(".env.test")) : {};

export default defineConfig({
  schema: "./prisma/schema.prisma",
  migrations: { path: "./prisma/migrations" },
  datasource: { url: getTestDatabaseUrl(process.env, testEnv) },
});
