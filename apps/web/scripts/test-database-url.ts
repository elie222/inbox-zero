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
