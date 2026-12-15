import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("checks referenced files, relative links and workspace commands in a fresh checkout", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "agent-references-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd });
  const run = () =>
    spawnSync(process.execPath, ["scripts/check-agent-references.mjs"], {
      cwd,
      timeout: 10_000,
      encoding: "utf8",
    });
  git("init", "-q");
  for (const dir of ["scripts", "apps/web", ".claude/skills/example"]) {
    mkdirSync(join(cwd, dir), { recursive: true });
  }
  copyFileSync(
    new URL("./check-agent-references.mjs", import.meta.url),
    join(cwd, "scripts/check-agent-references.mjs"),
  );
  writeFileSync(join(cwd, "package.json"), '{"scripts":{}}');
  writeFileSync(
    join(cwd, "apps/web/package.json"),
    '{"name":"inbox-zero-ai","scripts":{"test-ai":"vitest"}}',
  );
  writeFileSync(join(cwd, "apps/web/page.tsx"), "");
  mkdirSync(join(cwd, "apps/web/src"));
  writeFileSync(join(cwd, "apps/web/src/index.ts"), "");
  writeFileSync(join(cwd, ".claude/skills/testing.md"), "");
  const guide = join(cwd, ".claude/skills/example/SKILL.md");
  const valid = [
    "- apps/web/page.tsx",
    "[Tests](../testing.md#unit)",
    "pnpm -F inbox-zero-ai test-ai",
    "pnpm --filter inbox-zero-ai exec prisma generate",
    "// pnpm -F inbox-zero-ai test-ai",
    "// Run: EVAL_MODELS=all pnpm -F inbox-zero-ai test-ai",
    "// Run: pnpm -F inbox-zero-ai test-ai",
    "// Run in apps/web: pnpm test-ai",
    "// Run in apps/web/src: pnpm test-ai",
    "// Run in apps/web/src: pnpm -F inbox-zero-ai test-ai",
    "// Run in CI: pnpm install",
    "// Run in CI/CD: pnpm install",
    "// Run in the repo root: pnpm -F inbox-zero-ai test-ai",
    "// pnpm scripts take --filter",
    "// EVAL_MODELS=all pnpm runs the whole eval suite",
    "// NODE_ENV=production pnpm builds are slower",
    "// Note: pnpm buildci requires prisma generate",
    "// Note: pnpm shortnote",
    "// pnpm reads .npmrc for registry config",
    "// pnpm uses pnpm-workspace.yaml for workspace config",
    "// pnpm why - explains the dependency tree",
    "// pnpm workspaces - shared dependency hoisting",
    "// pnpm handles - stdin markers",
    "// pnpm scripts take --filter and -F flags",
    "// pnpm commands such as --filter target one workspace",
    "// pnpm docs describe flags such as --filter",
    "// pnpm why react --recursive",
    "// pnpm list react --json",
    "// pnpm ls react --json",
    "// pnpm tst src/utils/example.test.ts --coverage",
    "// pnpm i",
    "// pnpm setup",
    "[Web](../../../apps/web/)",
    "[Example](../example)",
  ].join("\n");
  writeFileSync(guide, valid);
  git("add", "package.json", "scripts", "apps", ".claude");
  const clean = run();
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stderr, /possible unknown pnpm script buildci/);
  assert.match(clean.stderr, /possible unknown pnpm script shortnote/);
  assert.doesNotMatch(clean.stderr, /possible unknown pnpm script test-ai/);
  writeFileSync(guide, "// Run: pnpm start\npnpm stop\npnpm -F inbox-zero-ai restart");
  const missing = run();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /unknown reference start/);
  assert.match(missing.stderr, /unknown reference stop/);
  assert.match(missing.stderr, /unknown reference restart/);
  writeFileSync(join(cwd, "server.js"), "");
  writeFileSync(join(cwd, "apps/web/server.js"), "");
  git("add", "server.js", "apps/web/server.js");
  writeFileSync(guide, "pnpm start\npnpm -F inbox-zero-ai start");
  const filtered = run();
  assert.match(filtered.stderr, /SKILL\.md:2: unknown reference start/);
  assert.doesNotMatch(filtered.stderr, /SKILL\.md:1:/);

  writeFileSync(join(cwd, "package.json"), '{"scripts":{"stop":"echo stop"}}');
  writeFileSync(guide, "pnpm start\npnpm --filter inbox-zero-ai restart");
  assert.equal(run().status, 0);
  writeFileSync(guide, "pnpm -F inbox-zero-ai run restart");
  assert.match(run().stderr, /unknown reference restart/);

  writeFileSync(join(cwd, "package.json"), '{"scripts":{}}');
  writeFileSync(
    join(cwd, "apps/web/package.json"),
    '{"name":"inbox-zero-ai","scripts":{"test-ai":"vitest","stop":"echo stop","start":"echo start","restart":"echo restart"}}',
  );
  writeFileSync(guide, "pnpm -F inbox-zero-ai run restart\npnpm -F inbox-zero-ai restart");
  const lifecycle = run();
  assert.match(lifecycle.stderr, /SKILL\.md:2: unknown reference restart/);
  assert.doesNotMatch(lifecycle.stderr, /SKILL\.md:1:/);
  writeFileSync(guide, valid.replace("testing.md#", "testing.md/#"));
  assert.match(run().stderr, /unknown reference \.\.\/testing\.md\//);
  writeFileSync(
    guide,
    "// pnpm tset foo bar --watch\n// pnpm tset foo bar -w",
  );
  const ambiguous = run();
  assert.equal(ambiguous.status, 0);
  assert.match(ambiguous.stderr, /SKILL\.md:1: possible unknown pnpm script tset/);
  assert.match(ambiguous.stderr, /SKILL\.md:2: possible unknown pnpm script tset/);
  writeFileSync(guide, "// Run in ./missing: pnpm -F inbox-zero-ai test-ai");
  assert.match(run().stderr, /unknown reference \.\/missing/);
  const examples = [
    "// Run in .: pnpm tset",
    "// Run in CI: pnpm tset",
    "// Run in CI/CD: pnpm tset",
    "// Run in apps/web: pnpm tset",
    "// Run in apps/web/src: pnpm tset",
    "// Run:pnpm tset foo bar --watch",
    "// Run: pnpm tset foo bar --watch",
    "// Multi-model: MODE=all pnpm tset foo bar --watch",
    "// Run with: pnpm tset unit -",
    "// pnpm tset",
    "// Run: pnpm tset unit -",
    "// Run: MODE=all pnpm tset src/file.test.ts --coverage",
    "// Example: `pnpm tset unit --run`",
    "pnpm tset",
  ];
  writeFileSync(guide, examples.join("\n"));
  const commands = run();
  assert.equal(commands.status, 1);
  for (const index of examples.keys()) {
    assert.ok(
      commands.stderr.includes(`SKILL.md:${index + 1}: unknown reference tset\n`),
      commands.stderr,
    );
  }
  writeFileSync(guide, valid);
  git("mv", "apps/web/page.tsx", "apps/web/renamed.tsx");
  assert.match(run().stderr, /unknown reference apps\/web\/page\.tsx/);
  writeFileSync(
    guide,
    valid
      .replace("testing.md", "missing.md")
      .replaceAll("inbox-zero-ai", "inbox-typo")
      .concat("\n// Run: pnpm tests\n// Run: MODE=all pnpm buildci\npnpm run install\npnpm run-script why\npnpm -F inbox-zero-ai run exec\n[Gone](../gone/)"),
  );
  const broken = run();
  assert.equal(broken.status, 1);
  for (const reference of ["tests", "buildci", "install", "why", "exec", "../gone/"]) {
    assert.ok(broken.stderr.includes(`unknown reference ${reference}`), broken.stderr);
  }
  assert.match(
    broken.stderr,
    /SKILL\.md:2: unknown reference \.\.\/missing\.md/,
  );
  assert.match(broken.stderr, /SKILL\.md:3: unknown reference inbox-typo/);
  assert.match(broken.stderr, /SKILL\.md:4: unknown reference inbox-typo/);
  assert.match(broken.stderr, /SKILL\.md:5: unknown reference inbox-typo/);
  assert.match(broken.stderr, /SKILL\.md:6: unknown reference inbox-typo/);
  assert.match(broken.stderr, /SKILL\.md:7: unknown reference inbox-typo/);

  git("mv", "apps/web/renamed.tsx", "apps/web/page.tsx");
  writeFileSync(guide, valid);
  assert.equal(run().status, 0);
  for (const [file, target] of [
    ["AGENTS.md", ".claude/skills/testing.md"],
    ["apps/web/package.json", "../../package.json"],
  ]) {
    const path = join(cwd, file);
    rmSync(path, { force: true });
    symlinkSync(target, path);
    git("add", file);
    const result = run();
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(`Expected a regular checkout file: ${file}`));
    git("rm", "-qf", file);
  }
  writeFileSync(guide, "x".repeat(1024 * 1024 + 1));
  const oversized = run();
  assert.equal(oversized.status, 1);
  assert.match(oversized.stderr, /File exceeds 1 MiB: .*SKILL\.md/);
});
