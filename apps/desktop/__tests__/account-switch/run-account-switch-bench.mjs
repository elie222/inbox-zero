import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

// Builds the desktop app, then runs account-switch-bench-main.ts in Electron
// and prints its ACCOUNT_SWITCH_BENCH line.

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = join(here, "../..");
const electronBin = createRequire(import.meta.url)("electron");
const RUN_TIMEOUT_MS = 300_000;
const BUILD_TIMEOUT_MS = 120_000;

// DESKTOP_MAIN points at another build, e.g. a baseline to compare against.
const desktopMain =
  process.env.DESKTOP_MAIN ?? join(desktopRoot, "dist/main.js");
if (!process.env.DESKTOP_MAIN) {
  const build = spawnSync(process.execPath, ["esbuild.config.mjs"], {
    cwd: desktopRoot,
    encoding: "utf8",
    timeout: BUILD_TIMEOUT_MS,
  });
  if (build.status !== 0) {
    process.stderr.write(
      `desktop build failed${build.error ? `: ${build.error.message}` : ""}\n${build.stdout}${build.stderr}`,
    );
    process.exit(1);
  }
}

const directory = await mkdtemp(join(tmpdir(), "electron-account-switch-"));
const userData = await mkdtemp(join(tmpdir(), "electron-account-switch-data-"));
try {
  const harness = join(directory, "account-switch-bench-main.mjs");
  await esbuild.build({
    entryPoints: [join(here, "account-switch-bench-main.ts")],
    outfile: harness,
    bundle: true,
    platform: "node",
    format: "esm",
    external: ["electron"],
  });
  process.stdout.write(
    await runElectron(harness, {
      DESKTOP_MAIN: desktopMain,
      ELECTRON_USER_DATA: userData,
      INBOX_ZERO_LOCAL_MAIL: "0",
      INBOX_ZERO_LOCAL_MAIL_SMOKE: "0",
    }),
  );
} catch (error) {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exitCode = 1;
} finally {
  await rm(directory, { recursive: true, force: true });
  await rm(userData, { recursive: true, force: true, maxRetries: 10 });
}

function runElectron(script, extraEnv) {
  return new Promise((resolve, reject) => {
    const useXvfb = process.platform === "linux";
    const child = spawn(
      useXvfb ? "xvfb-run" : electronBin,
      useXvfb ? ["-a", electronBin, script, "--no-sandbox"] : [script],
      // Its own process group, so a timeout also stops what xvfb-run started.
      { env: { ...process.env, ...extraEnv }, detached: useXvfb },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
      for (const line of String(chunk).split("\n")) {
        if (line.startsWith("ACCOUNT_SWITCH_"))
          process.stderr.write(`${line}\n`);
      }
    });
    const timer = setTimeout(() => {
      if (useXvfb) process.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
      reject(new Error(`account switch bench timed out\n${stdout}\n${stderr}`));
    }, RUN_TIMEOUT_MS);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && stdout.includes("ACCOUNT_SWITCH_BENCH ")) {
        resolve(stdout);
        return;
      }
      reject(
        new Error(`account switch bench exited ${code}\n${stdout}\n${stderr}`),
      );
    });
  });
}
