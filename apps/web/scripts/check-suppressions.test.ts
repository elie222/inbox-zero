import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("rejects disabled checks in tracked code while allowing string literals", () => {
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
      "// @ts-nocheck\n// @ts-ignore\nconst value = 1;\n/*\n * @ts-ignore\n * eslint-disable\n */",
    );
    execFileSync("git", ["add", "root.config.ts"], { cwd });
    const result = check();
    expect(result.status).toBe(1);
    expect(
      result.stderr
        .trim()
        .split("\n")
        .map((line) => line.split(": ", 1)[0]),
    ).toEqual([
      "example.tsx:1",
      "example.tsx:2",
      "example.tsx:3",
      "root.config.ts:1",
      "root.config.ts:2",
      "root.config.ts:5",
      "root.config.ts:6",
    ]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
