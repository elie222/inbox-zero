type Environment = Record<string, string | undefined>;

export function getTestDatabaseUrl(shell: Environment, file: Environment = {}) {
  // The suites use truthiness, so even the string "false" would enable destructive fixtures.
  if (
    (shell.RUN_DB_TESTS && shell.RUN_DB_TESTS !== "true") ||
    (file.RUN_DB_TESTS !== undefined &&
      file.RUN_DB_TESTS !== shell.RUN_DB_TESTS)
  ) {
    throw new Error(
      "Use test-db to set RUN_DB_TESTS=true explicitly. Remove conflicting settings from the test env file.",
    );
  }

  const url = shell.DATABASE_URL;
  if (!url)
    throw new Error("Set DATABASE_URL explicitly to a disposable database.");
  const target = URL.parse(url);
  // pg accepts connection overrides in the query string. Check the original path
  // as well because URL parsing normalizes dot segments.
  if (
    !target ||
    !["localhost", "127.0.0.1", "[::1]"].includes(target.hostname) ||
    !/^postgres(?:ql)?:\/\/[^/?#]+\/(?:test|[\w-]+_test)$/.test(url)
  ) {
    throw new Error(
      "Use a disposable PostgreSQL database on loopback named test or ending in _test, without URL parameters.",
    );
  }

  // Prisma migrations, the app client and raw pg fixtures resolve different aliases.
  for (const key of [
    "DATABASE_URL",
    "PREVIEW_DATABASE_URL",
    "PREVIEW_DATABASE_URL_UNPOOLED",
    "DIRECT_URL",
    "DATABASE_URL_UNPOOLED",
  ]) {
    if (
      [shell[key], file[key]].some(
        (value) => value !== undefined && value !== url,
      )
    ) {
      throw new Error(
        `Conflicting ${key} for database tests. Use the same disposable DATABASE_URL for migrations and fixtures.`,
      );
    }
  }
  return url;
}
