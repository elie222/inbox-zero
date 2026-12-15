import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createContext, Script } from "node:vm";
import { isMainThread, parentPort, Worker } from "node:worker_threads";
import ts from "typescript";

const [
  label,
  root = fileURLToPath(new URL("../__tests__/playwright/", import.meta.url)),
] = process.argv.slice(2);
if (!label?.trim()) {
  console.error(
    'Usage: node apps/web/scripts/find-playwright-selectors.mjs "Send later"',
  );
  process.exit(1);
}

// Only this fixed expression executes. Selector source is passed as data.
const regexTest = new Script("new RegExp(pattern, flags).test(subject)");
const regexContext = createContext();
const textLocators = new Set([
  "getByAltText",
  "getByLabel",
  "getByPlaceholder",
  "getByText",
  "getByTitle",
]);
if (isMainThread) {
  // A per-pattern timeout alone lets a long series of slow patterns stall lookup.
  const worker = new Worker(new URL(import.meta.url), {
    argv: process.argv.slice(2),
  });
  let files;
  let completed = 0;
  worker.on("message", (progress) => {
    if (Array.isArray(progress)) files = progress;
    else completed = progress;
  });
  const timer = setTimeout(() => {
    console.error("Selector scan exceeded 10 seconds. Results are incomplete.");
    process.exitCode = 1;
    worker.terminate();
    if (!files) {
      console.error("Source file discovery did not finish.");
      return;
    }
    for (const file of files.slice(completed)) {
      console.error(`Scan unfinished: ${escapeControls(file)}`);
    }
  }, 10_000);
  worker.on("error", () => {
    console.error("Selector scan failed. Results are incomplete.");
    process.exitCode = 1;
  });
  worker.on("exit", (code) => {
    clearTimeout(timer);
    if (code) process.exitCode = 1;
  });
} else {
  scan();
}

function scan() {
  const base = realpathSync(root);
  const files = listSourceFiles(base);
  parentPort.postMessage(files);
  for (const [index, file] of files.entries()) {
    let contents;
    let reason = "unreadable, external or non-regular file";
    try {
      const path = realpathSync(join(base, file));
      const rel = relative(base, path);
      if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`)) {
        const stat = statSync(path);
        if (stat.size > 1024 * 1024) reason = "exceeds 1 MiB";
        else if (stat.isFile()) contents = readFileSync(path, "utf8");
      }
    } catch {
      // Avoid printing raw filesystem errors that include untrusted paths.
    }
    if (contents === undefined) {
      console.error(
        `${escapeControls(file)}: ${reason}. Results are incomplete.`,
      );
      process.exitCode = 1;
      parentPort.postMessage(index + 1);
      continue;
    }
    const source = ts.createSourceFile(file, contents, ts.ScriptTarget.Latest);
    let regexTimeMs = 0;
    let reportedLimit = false;
    visit(source);
    parentPort.postMessage(index + 1);

    function visit(node) {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression)
      ) {
        const method = node.expression.name.text;
        const [first, second] = node.arguments;
        const options = method === "filter" ? first : second;
        let value;
        if (method === "getByRole") value = option(options, "name");
        if (method === "filter" || method === "locator") {
          value = option(options, "hasText");
        }
        if (textLocators.has(method)) value = first;
        if (
          value &&
          ts.isRegularExpressionLiteral(value) &&
          regexTimeMs >= 500
        ) {
          if (!reportedLimit) {
            console.error(
              `${escapeControls(file)}: regex time limit reached. Results are incomplete.`,
            );
            process.exitCode = 1;
            reportedLimit = true;
          }
          value = undefined;
        }
        if (value) {
          const start = performance.now();
          const match = matches(
            value,
            method,
            option(options, "exact")?.kind === ts.SyntaxKind.TrueKeyword,
          );
          if (ts.isRegularExpressionLiteral(value)) {
            regexTimeMs += performance.now() - start;
          }
          if (match !== false) {
            const { line } = source.getLineAndCharacterOfPosition(
              value.getStart(source),
            );
            const location = `${escapeControls(file)}:${line + 1}`;
            if (match === null) {
              console.error(
                `${location}: invalid or timed-out regex. Results are incomplete.`,
              );
              process.exitCode = 1;
            } else {
              console.log(
                `${location}: ${method} ${escapeControls(value.getText(source))}`,
              );
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    }
  }
}

function listSourceFiles(base) {
  const files = [];
  const pending = [""];
  while (pending.length) {
    const directory = pending.pop();
    let entries;
    try {
      entries = readdirSync(join(base, directory), { withFileTypes: true });
    } catch {
      console.error(
        `${escapeControls(directory || ".")}: unreadable directory. Results are incomplete.`,
      );
      process.exitCode = 1;
      continue;
    }
    for (const entry of entries) {
      const file = join(directory, entry.name);
      if (entry.isDirectory()) pending.push(file);
      if (/\.(?:tsx?|m?js)$/.test(entry.name)) {
        files.push(file);
      } else if (entry.isSymbolicLink()) {
        try {
          if (statSync(join(base, file)).isFile()) continue;
        } catch {
          // An unresolved link may also hide a directory.
        }
        console.error(
          `${escapeControls(file)}: skipped directory or unresolved symlink. Results are incomplete.`,
        );
        process.exitCode = 1;
      }
    }
  }
  return files.sort();
}

function option(node, name) {
  if (!node || !ts.isObjectLiteralExpression(node)) return;
  return node.properties.find(
    (p) => ts.isPropertyAssignment(p) && p.name.text === name,
  )?.initializer;
}

function matches(node, method, exact) {
  const normalize = (text) =>
    text
      .replace(/[\u200b\u00ad]/g, "")
      .trim()
      .replace(/\s+/g, " ");
  if (ts.isRegularExpressionLiteral(node)) {
    const end = node.text.lastIndexOf("/");
    Object.assign(regexContext, {
      pattern: node.text.slice(1, end),
      flags: node.text.slice(end + 1),
      subject: method === "getByRole" ? normalize(label) : label,
    });
    try {
      return regexTest.runInContext(regexContext, { timeout: 100 });
    } catch {
      return null;
    }
  }
  if (!ts.isStringLiteralLike(node)) return false;
  const attribute =
    method === "getByTitle" ||
    method === "getByAltText" ||
    method === "getByPlaceholder";
  const expected = attribute ? node.text : normalize(node.text);
  if (!expected) return false;
  const actual = attribute ? label : normalize(label);
  if (exact) return actual === expected;
  if (method === "getByRole")
    return actual.toUpperCase().includes(expected.toUpperCase());
  return actual.toLowerCase().includes(expected.toLowerCase());
}

function escapeControls(text) {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) => {
    const hex = char.codePointAt(0).toString(16);
    return hex.length > 4 ? `\\u{${hex}}` : `\\u${hex.padStart(4, "0")}`;
  });
}
