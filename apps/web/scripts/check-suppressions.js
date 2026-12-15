const { execFileSync } = require("node:child_process");
const ts = require("typescript");

// Include config files and root scripts outside Biome's project globs.
const paths = execFileSync(
  "git",
  [
    "ls-files",
    "-z",
    "--",
    "*.[cm]ts",
    "*.[cm]js",
    "*.ts",
    "*.tsx",
    "*.js",
    "*.jsx",
  ],
  { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
);

for (const file of paths.split("\0").filter(Boolean)) {
  // Decode BOM-marked UTF-16 the same way as the compiler before filtering.
  const text = ts.sys.readFile(file);
  if (text === undefined) throw new Error(`Cannot read ${file}`);
  if (!/eslint-disable|@ts-ignore|@ts-nocheck/i.test(text)) continue;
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
      if (
        /^[\s*/]*(?:eslint-disable\b|@ts-ignore)/.test(line) ||
        /^[\s*/]*@ts-nocheck\b/i.test(line)
      ) {
        lines.add(firstLine + offset);
      }
    }
  }
}
