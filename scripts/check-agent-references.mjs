import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { posix, resolve } from "node:path";
import { chdir } from "node:process";
import { fileURLToPath } from "node:url";

chdir(fileURLToPath(new URL("../", import.meta.url)));
const files = new Set(
  execFileSync("git", ["ls-files", "-z"], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  }).split("\0"),
);
// pnpm 12.18.0 commands excluding package-dependent lifecycle commands. This job runs before dependencies are installed.
const pnpmCommands = new Set(
  `access add adduser approve approve-builds audit bin bugs c cache cat-file
cat-index change ci clean clean-install completion config create dedupe deploy
deprecate dislink dist-tag dist-tags dlx docs doctor env exec fetch find
find-hash get help home i ic ignored-builds import info init install
install-clean install-test issues it la lane licences licenses link list ll ln
login logout ls m multi outdated owner owners pack pack-app patch patch-commit
patch-remove peers permissions ping pipeline pkg prefix profile prune publish
purge rb rebuild recursive remove repo rm root rt run run-script
runtime s sbom se search self-update set set-script setup shim show ss stage
star stars store t tasks team test token tst un undeprecate uni
uninstall unlink unpublish unstar up update upgrade v version view whoami why
with`.split(/\s+/),
);
const directories = new Set();
for (const file of files) {
  let dir = posix.dirname(file);
  while (!directories.has(dir)) {
    directories.add(dir);
    dir = posix.dirname(dir);
  }
}
const rootScripts = readPackage("package.json").scripts;
// Filtered start requires a declared script even when the package has server.js.
if (files.has("server.js")) rootScripts.start ??= "node server.js";
const workspaces = new Map();
for (const file of files) {
  if (/^(apps|packages)\/[^/]+\/package\.json$/.test(file)) {
    const pkg = readPackage(file);
    workspaces.set(pkg.name, pkg.scripts);
    workspaces.set(`./${posix.dirname(file)}`, pkg.scripts);
  }
}
const documents = [...files].filter((file) =>
  /^(?:(?:\.claude|\.cursor\/rules|agents)\/.*\.mdc?|(?:.*\/)?(?:AGENTS|CLAUDE)\.md)$/.test(
    file,
  ),
);

for (const file of documents) {
  const lines = readCheckoutFile(file).split("\n");
  for (const [index, line] of lines.entries()) {
    // Only literal repository paths. Templates use <placeholders>.
    for (const [, path] of line.matchAll(
      /(?:^|[\s`(])((?:apps|packages|scripts|\.claude|\.cursor)\/[\w.()[\]/-]+\.(?:[cm]?[jt]sx?|mdc?|prisma|json|sh))(?=$|[\s`),:])/g,
    )) {
      if (!files.has(path)) report(file, index, path);
    }
    for (const [, link] of line.matchAll(
      /\]\(((?:[^\s()#]|\([^()\s]*\))+)(?:#[^)]*)?\)/g,
    )) {
      if (/^(?:[a-z]+:|\/)/i.test(link) && !link.startsWith("mdc:")) continue;
      const target = link.startsWith("mdc:")
        ? link.slice(4)
        : posix.join(posix.dirname(file), link);
      if (!files.has(target) && !directories.has(target.replace(/\/$/, ""))) report(file, index, link);
    }
    const commandLine = getCommandLine(line.trim(), file, index);
    for (const [, workspace, run, command] of commandLine.matchAll(
      /(?:^|`)pnpm (?:(?:-F |--filter[ =])([@\w./-]+) )?(run(?:-script)? )?([a-z][\w:-]*)\b/g,
    )) {
      const scripts = workspace ? workspaces.get(workspace) : rootScripts;
      if (!scripts) {
        report(file, index, workspace);
        continue;
      }
      if (!run && command === "restart") {
        // pnpm 12 runs restart at the root even with -F. Explicit run restart honors the filter.
        if (
          !Object.hasOwn(rootScripts, "stop") ||
          !Object.hasOwn(rootScripts, "start")
        ) {
          report(file, index, command);
        }
        continue;
      }
      if (!run && pnpmCommands.has(command)) continue;
      if (!Object.hasOwn(scripts, command)) report(file, index, command);
    }
  }
}
console.log(`Checked ${documents.length} agent documents`);

function getCommandLine(line, file, index) {
  const example = line.replace(/^\/\/[^:]+: +/, "");
  const body = example.replace(/^\/\/ +/, "");
  const command = body.replace(/^(?:[A-Z_]+=[^ ]+ +)+/, "");
  if (body === example) return command;

  // Bare comments can be prose. A path or assignment alone isn't enough
  // to treat a sentence with several words as a shell invocation.
  const [tool, script, ...args] = command.split(/ +/);
  if (tool !== "pnpm" || !script) return line;
  if (script === "run" || /[:-]/.test(script) || !args.length) return command;
  if (body !== command && args.length === 1) return command;
  // A flag inside a sentence is ambiguous. Recognize leading options and
  // trailing switches after paths, stdin or one positional argument.
  const isOption = (arg) => arg !== "-" && arg.startsWith("-");
  if (isOption(args[0])) return command;
  const words = args.filter(
    (arg) => arg !== "-" && !isOption(arg) && !/[./]/.test(arg),
  );
  if (!words.length || (words.length === 1 && args.at(-1).startsWith("-"))) {
    return command;
  }
  // Ambiguous comments should surface typos without blocking CI on prose.
  if (
    args.some(isOption) &&
    /^[a-z]\w*$/.test(script) &&
    !pnpmCommands.has(script) &&
    !Object.hasOwn(rootScripts, script)
  ) {
    console.warn(
      `${file}:${index + 1}: possible unknown pnpm script ${script}. Use "// Run:" for an explicit command.`,
    );
  }
  return line;
}

function readCheckoutFile(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || realpathSync(path) !== resolve(path)) {
    throw new Error(`Expected a regular checkout file: ${path}`);
  }
  if (stat.size > 1024 * 1024) throw new Error(`File exceeds 1 MiB: ${path}`);
  return readFileSync(path, "utf8");
}

function readPackage(path) {
  const pkg = JSON.parse(readCheckoutFile(path));
  pkg.scripts ??= {};
  return pkg;
}

function report(file, index, reference) {
  console.error(`${file}:${index + 1}: unknown reference ${reference}`);
  process.exitCode = 1;
}
