import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { chdir } from "node:process";
import { fileURLToPath } from "node:url";

chdir(fileURLToPath(new URL("../", import.meta.url)));
const files = new Set(
  execFileSync("git", ["ls-files", "-z"], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  }).split("\0"),
);
const pnpmCommands = new Set(["add", "dlx", "exec", "install"]);
const rootScripts = readScripts("package.json");
const webScripts = readScripts("apps/web/package.json");
const documents = [...files].filter((file) =>
  /^(?:(?:\.claude|\.cursor\/rules|agents)\/.*\.mdc?|(?:.*\/)?(?:AGENTS|CLAUDE)\.md)$/.test(
    file,
  ),
);

for (const file of documents) {
  const lines = readFileSync(file, "utf8").split("\n");
  for (const [index, line] of lines.entries()) {
    // Only literal repository paths. Templates use <placeholders>.
    for (const [, path] of line.matchAll(
      /(?:^|[\s`(])((?:apps|packages|scripts|\.claude|\.cursor)\/[\w.()\[\]/-]+\.(?:[cm]?[jt]sx?|mdc?|prisma|json|sh))(?=$|[\s`),:])/g,
    )) {
      if (!files.has(path)) report(file, index, path);
    }
    // Ignore prose about pnpm. Shell examples can start with environment assignments.
    const commandLine = line.trimStart().replace(/^(?:[A-Z_]+=[^ ]+ +)+/, "");
    for (const [, workspace, command] of commandLine.matchAll(
      /(?:^|`|^\/\/ [^:]+: )pnpm (?:(-F|--filter) inbox-zero-ai )?(?:run )?([a-z][\w:-]*)\b/g,
    )) {
      if (pnpmCommands.has(command)) continue;
      const scripts = workspace ? webScripts : rootScripts;
      if (!Object.hasOwn(scripts, command)) report(file, index, command);
    }
  }
}
console.log(`Checked ${documents.length} agent documents`);

function readScripts(path) {
  return JSON.parse(readFileSync(path, "utf8")).scripts;
}

function report(file, index, reference) {
  console.error(`${file}:${index + 1}: unknown reference ${reference}`);
  process.exitCode = 1;
}
