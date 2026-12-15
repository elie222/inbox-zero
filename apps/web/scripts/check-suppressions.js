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
    if (ts.isToken(node)) {
      ts.forEachLeadingCommentRange(text, node.pos, check);
      ts.forEachTrailingCommentRange(text, node.end, check);
      return;
    }
    for (const child of node.getChildren(source)) visit(child);
  }

  function check(start, end) {
    const body = text.slice(start + 2, end);
    for (const match of body.matchAll(
      /^[\t */]*(?:eslint-disable|@ts-ignore|@ts-nocheck)\b/gm,
    )) {
      const position = start + 2 + match.index;
      lines.add(source.getLineAndCharacterOfPosition(position).line + 1);
    }
  }
}
