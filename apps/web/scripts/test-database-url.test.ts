import { describe, expect, it } from "vitest";
import { getTestDatabaseUrl } from "./test-database-url";

const DATABASE_URL = "postgresql://localhost:5433/disposable";
const other = "postgresql://localhost:5434/other";

describe("database test targets", () => {
  it("requires an explicit URL even if a test file supplies one", () => {
    expect(() => getTestDatabaseUrl({}, { DATABASE_URL })).toThrow(
      "DATABASE_URL",
    );
  });

  it.each([
    "1",
    "false",
    "0",
  ])("refuses ambiguous RUN_DB_TESTS=%s", (RUN_DB_TESTS) => {
    expect(() => getTestDatabaseUrl({ DATABASE_URL, RUN_DB_TESTS })).toThrow(
      "RUN_DB_TESTS",
    );
  });

  it("does not allow an env file to enable or silently disable fixtures", () => {
    expect(() =>
      getTestDatabaseUrl({ DATABASE_URL }, { RUN_DB_TESTS: "true" }),
    ).toThrow("RUN_DB_TESTS");
    expect(() =>
      getTestDatabaseUrl(
        { DATABASE_URL, RUN_DB_TESTS: "true" },
        { RUN_DB_TESTS: "" },
      ),
    ).toThrow("RUN_DB_TESTS");
  });

  it.each([
    "PREVIEW_DATABASE_URL_UNPOOLED",
    "PREVIEW_DATABASE_URL",
    "DIRECT_URL",
    "DATABASE_URL_UNPOOLED",
    "DATABASE_URL",
  ])("rejects conflicting %s in the shell or test file", (key) => {
    const env = { DATABASE_URL, RUN_DB_TESTS: "true" };
    expect(() => getTestDatabaseUrl(env, { [key]: other })).toThrow(key);
    if (key !== "DATABASE_URL")
      expect(() => getTestDatabaseUrl({ ...env, [key]: other })).toThrow(key);
    expect(getTestDatabaseUrl({ ...env, [key]: DATABASE_URL })).toBe(
      DATABASE_URL,
    );
  });
});
