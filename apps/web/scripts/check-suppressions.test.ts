import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("rejects disabled checks in tracked code while allowing strings and JSX text", () => {
  const cwd = mkdtempSync(join(tmpdir(), "suppression-check-"));
  const check = () =>
    spawnSync(
      process.execPath,
      [join(process.cwd(), "scripts/check-suppressions.js")],
      { cwd, encoding: "utf8", stdio: "pipe" },
    );
  try {
    execFileSync("git", ["init", "-q"], { cwd });
    writeFileSync(
      join(cwd, "example.tsx"),
      [
        'const text = "// eslint-disable";',
        "const example = `// @ts-ignore`;",
        "const element = <div>// eslint-disable</div>;",
        "const block = <div>\n  /* @ts-ignore */\n</div>;",
        "// @ts-expect-error - deliberate invalid input",
        'const count: number = "bad";',
      ].join("\n"),
    );
    execFileSync("git", ["add", "example.tsx"], { cwd });
    expect(check()).toMatchObject({ status: 0, stderr: "" });
    writeFileSync(
      join(cwd, "example.tsx"),
      [
        "// eslint-disable-next-line",
        "const element = <div>{/* eslint-disable */}</div>;",
        "const value = 1; // eslint-disable-line",
      ].join("\n"),
    );
    writeFileSync(
      join(cwd, "root.config.ts"),
      [
        "// @ts-nocheck",
        "// @ts-ignore",
        "const value = 1;",
        "/*",
        " * @ts-ignore",
        " * eslint-disable",
        " */",
        "//\v@ts-ignore",
        "/*\f@ts-ignore */",
        "//\u00a0@ts-ignore",
        "///\u3000@ts-nocheck",
        "// @ts-ignored",
        "/* @ts-ignoreX */",
      ].join("\n"),
    );
    writeFileSync(join(cwd, "uppercase.ts"), "// @TS-NOCHECK");
    const utf16 = Buffer.from(
      "\ufeff// @ts-ignore\nconst n: number = 'bad';",
      "utf16le",
    );
    writeFileSync(join(cwd, "little.ts"), utf16);
    writeFileSync(join(cwd, "big.ts"), utf16.swap16());
    execFileSync("git", ["add", "."], { cwd });
    const result = check();
    expect(result.status).toBe(1);
    expect(
      result.stderr
        .trim()
        .split("\n")
        .map((line) => line.split(": ", 1)[0]),
    ).toEqual([
      "big.ts:1",
      "example.tsx:1",
      "example.tsx:2",
      "example.tsx:3",
      "little.ts:1",
      "root.config.ts:1",
      "root.config.ts:2",
      "root.config.ts:5",
      "root.config.ts:6",
      "root.config.ts:8",
      "root.config.ts:9",
      "root.config.ts:10",
      "root.config.ts:11",
      "root.config.ts:12",
      "root.config.ts:13",
      "uppercase.ts:1",
    ]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
