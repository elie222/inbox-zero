import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("finds static accessible names and regexes across specs and helpers", () => {
  const cwd = mkdtempSync(join(tmpdir(), "selector-lookup-"));
  try {
    writeFileSync(
      join(cwd, "mail.spec.ts"),
      [
        'page.getByRole("button", { name: "Send", exact: true });',
        'page.getByRole("menuitem", {',
        "  name: /^send\\s+later$/i,",
        "});",
        'page.getByText("Send later");',
        'page.getByLabel("Send");',
        'page.getByRole("button", { name: "" });',
        'page.getByRole("button", { name: dynamicName });',
        'page.locator("li").filter({ hasText: "later" });',
        '// page.getByText("Send later")',
        'page.locator("li", { hasText: "Send later" });',
        'page.getByRole("button", { name: /^send later$/i });',
        'page.getByPlaceholder("Send later");',
        'page.getByAltText("Send later");',
        "page.getByText(/^Send later$/);",
        'page.getByTitle("Send  later", { exact: true });',
      ].join("\n"),
    );
    writeFileSync(join(cwd, "helper.ts"), 'page.getByTitle("Send");');
    writeFileSync(
      join(cwd, "unsafe\nname.ts"),
      "page.getByText(/Send|\u001b[2J]\u{1d173}/);",
    );
    const output = execFileSync(
      process.execPath,
      [
        join(process.cwd(), "scripts/find-playwright-selectors.mjs"),
        "Send  later",
        cwd,
      ],
      { cwd, encoding: "utf8", timeout: 10_000 },
    );
    expect(output).toContain(
      "unsafe\\u000aname.ts:1: getByText /Send|\\u001b[2J]\\u{1d173}/",
    );
    expect(
      output
        .trim()
        .split("\n")
        .map((line) => line.split(": ").at(0)),
    ).toEqual([
      "helper.ts:1",
      "mail.spec.ts:3",
      "mail.spec.ts:5",
      "mail.spec.ts:6",
      "mail.spec.ts:9",
      "mail.spec.ts:11",
      "mail.spec.ts:12",
      "mail.spec.ts:16",
      "unsafe\\u000aname.ts:1",
    ]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("reports oversized sources and continues scanning later files", () => {
  const cwd = mkdtempSync(join(tmpdir(), "selector-size-"));
  try {
    const selector = 'page.getByText("Send");';
    writeFileSync(join(cwd, "large.ts"), selector.padEnd(1024 * 1024 + 1));
    writeFileSync(join(cwd, "small.ts"), selector);
    const result = spawnSync(
      process.execPath,
      [
        join(process.cwd(), "scripts/find-playwright-selectors.mjs"),
        "Send",
        cwd,
      ],
      { cwd, encoding: "utf8", timeout: 5000 },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "large.ts: exceeds 1 MiB. Results are incomplete.",
    );
    expect(result.stdout.trim()).toBe('small.ts:1: getByText "Send"');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("bounds regex evaluation and reports incomplete results", () => {
  const cwd = mkdtempSync(join(tmpdir(), "selector-timeout-"));
  try {
    writeFileSync(
      join(cwd, "slow.ts"),
      `${"page.getByText(/^(a+)+$/);\n".repeat(104)}page.getByText(/^aaa/);\npage.getByText("aaa");`,
    );
    mkdirSync(join(cwd, ".fixtures"));
    writeFileSync(
      join(cwd, ".fixtures", ".helper.ts"),
      'page.getByText("aaa");',
    );
    writeFileSync(join(cwd, "z-last.ts"), "page.getByText(/^aaa/);");
    const result = spawnSync(
      process.execPath,
      [
        join(process.cwd(), "scripts/find-playwright-selectors.mjs"),
        `${"a".repeat(50)}!`,
        cwd,
      ],
      { cwd, encoding: "utf8", timeout: 4000 },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("slow.ts:1");
    expect(result.stderr).toContain(
      "slow.ts:105: regex time limit reached. Results are incomplete.",
    );
    expect(result.stdout.trim().split("\n")).toEqual([
      `${join(".fixtures", ".helper.ts")}:1: getByText "aaa"`,
      'slow.ts:106: getByText "aaa"',
      "z-last.ts:1: getByText /^aaa/",
    ]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("continues past unreadable paths and matches non-exact Unicode role names", () => {
  const fixture = mkdtempSync(join(tmpdir(), "selector-paths-"));
  const cwd = join(fixture, "specs");
  try {
    mkdirSync(cwd);
    writeFileSync(join(fixture, "outside.ts"), 'page.getByText("Straße");');
    symlinkSync("../outside.ts", join(cwd, "external.ts"));
    symlinkSync(".", join(cwd, "loop\nfolder"), "dir");
    symlinkSync("valid.ts", join(cwd, "alias.ts"));
    mkdirSync(join(cwd, "broken\nfile.ts"));
    symlinkSync("missing", join(cwd, "dangling\u001b.ts"));
    writeFileSync(
      join(cwd, "valid.ts"),
      [
        'page.getByRole("button", { name: "STRASSE" });',
        'page.getByRole("button", { name: "STRASSE", exact: true });',
        'page.getByText("STRASSE");',
      ].join("\n"),
    );
    const result = spawnSync(
      process.execPath,
      [
        join(process.cwd(), "scripts/find-playwright-selectors.mjs"),
        "Straße",
        cwd,
      ],
      { cwd, encoding: "utf8", timeout: 5000 },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("loop\\u000afolder");
    expect(result.stderr).toContain("external.ts");
    expect(result.stderr).toContain("broken\\u000afile.ts");
    expect(result.stderr).toContain("dangling\\u001b.ts");
    expect(result.stdout.trim().split("\n")).toEqual([
      'alias.ts:1: getByRole "STRASSE"',
      'valid.ts:1: getByRole "STRASSE"',
    ]);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "reports inaccessible subdirectories while scanning readable siblings",
  () => {
    const cwd = mkdtempSync(join(tmpdir(), "selector-directory-"));
    const blocked = join(cwd, "blocked\nfolder");
    try {
      mkdirSync(blocked);
      writeFileSync(join(blocked, "hidden.ts"), 'page.getByText("Send");');
      writeFileSync(join(cwd, "visible.ts"), 'page.getByText("Send");');
      chmodSync(blocked, 0);
      const result = spawnSync(
        process.execPath,
        [
          join(process.cwd(), "scripts/find-playwright-selectors.mjs"),
          "Send",
          cwd,
        ],
        { cwd, encoding: "utf8", timeout: 5000 },
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("blocked\\u000afolder");
      expect(result.stdout).toContain("visible.ts:1");
    } finally {
      try {
        if (existsSync(blocked)) chmodSync(blocked, 0o700);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }
  },
);
