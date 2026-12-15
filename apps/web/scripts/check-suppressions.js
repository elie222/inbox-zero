const { spawnSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const ts = require("typescript");

// Include config files and root scripts outside Biome's project globs.
const result = spawnSync(
  "git",
  [
    "grep",
    "-lzE",
    "eslint-disable|@ts-ignore|@ts-nocheck",
    "--",
    "*.[cm]ts",
    "*.[cm]js",
    "*.ts",
    "*.tsx",
    "*.js",
    "*.jsx",
  ],
  { encoding: "utf8" },
);
if (result.error) throw result.error;
if (result.status === 1) process.exit(0);
if (result.status !== 0) throw new Error(result.stderr || "git grep failed");

for (const file of result.stdout.split("\0").filter(Boolean)) {
  const text = readFileSync(file, "utf8");
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const lines = new Set();
  visit(source);
  for (const line of lines) {
    console.error(
      `${file}:${line}: Remove obsolete ESLint directives and TypeScript ignores.`,
    );
    process.exitCode = 1;
  }

  function visit(node) {
    // Inspect trivia before each token, including EOF. Looking past a closing
    // angle bracket would interpret the following JSX text as a comment.
    if (ts.isJsxText(node)) return;
    if (ts.isToken(node)) {
      ts.forEachLeadingCommentRange(text, node.pos, check);
      ts.forEachTrailingCommentRange(text, node.pos, check);
      return;
    }
    for (const child of node.getChildren(source)) visit(child);
  }

  function check(start, end) {
    const firstLine = source.getLineAndCharacterOfPosition(start).line + 1;
    const body = text.slice(start + 2, end);
    for (const [offset, line] of body
      .split(/\r\n|[\r\n\u2028\u2029]/)
      .entries()) {
      if (/^[\s*/]*(?:eslint-disable\b|@ts-ignore|@ts-nocheck\b)/.test(line)) {
        lines.add(firstLine + offset);
      }
    }
  }
}
