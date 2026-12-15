import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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

const textLocators = new Set([
  "getByAltText",
  "getByLabel",
  "getByPlaceholder",
  "getByText",
  "getByTitle",
]);
for (const file of globSync("**/*.{ts,tsx,js,mjs}", { cwd: root }).sort()) {
  const source = ts.createSourceFile(
    file,
    readFileSync(join(root, file), "utf8"),
    ts.ScriptTarget.Latest,
  );
  visit(source);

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
        matches(
          value,
          method,
          option(options, "exact")?.kind === ts.SyntaxKind.TrueKeyword,
        )
      ) {
        const { line } = source.getLineAndCharacterOfPosition(
          value.getStart(source),
        );
        const result = `${file}:${line + 1}: ${method} ${value.getText(source)}`;
        console.log(
          result.replace(
            /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
            (char) => `\\u${char.codePointAt(0).toString(16).padStart(4, "0")}`,
          ),
        );
      }
    }
    ts.forEachChild(node, visit);
  }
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
    return new RegExp(node.text.slice(1, end), node.text.slice(end + 1)).test(
      method === "getByRole" ? normalize(label) : label,
    );
  }
  if (!ts.isStringLiteralLike(node)) return false;
  const attribute =
    method === "getByTitle" ||
    method === "getByAltText" ||
    method === "getByPlaceholder";
  const expected = attribute ? node.text : normalize(node.text);
  if (!expected) return false;
  const actual = attribute ? label : normalize(label);
  return exact
    ? actual === expected
    : actual.toLowerCase().includes(expected.toLowerCase());
}
