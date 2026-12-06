import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  electronBinaryPath,
  electronCommand,
  hasElectronBinary,
} from "./electron-binary";

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");
const packagedBin = join(
  desktopRoot,
  "release/linux-unpacked/@inboxzerodesktop",
);
const hostedMailUrl = "https://www.getinboxzero.com/account-1/mail?type=inbox";

describe.skipIf(!hasElectronBinary())(
  "desktop packaged local mail renderer",
  () => {
    beforeAll(() => {
      const result = spawnSync(process.execPath, ["esbuild.config.mjs"], {
        cwd: desktopRoot,
        encoding: "utf8",
      });
      if (result.status !== 0) {
        throw new Error(
          `desktop build failed\n${result.stdout}\n${result.stderr}`,
        );
      }
    }, 60_000);
    it("boots product main from bundled assets and ignores a restored hosted window", async () => {
      const payload = await launchLocalMailSmoke(electronBinaryPath, [
        "--no-sandbox",
        "dist/main.js",
      ]);
      expect(payload.url).toContain("file:");
      expect(payload.url).toContain("renderer/index.html");
      expect(payload.url).not.toContain("getinboxzero.com");
      expect(payload.ready).toBe(true);
      expect(payload.engine).toBe(true);
    }, 90_000);

    it("waits for the target inbox and reuses the original view on return", async () => {
      const proof = await launchInboxSwitchSmoke();
      expect(proof).toEqual({
        visibleBeforeReady: ["/first/mail?accountScope=all"],
        visibleAfterReady: ["/second/mail"],
        canceledPendingSwitch: true,
        windowCountAfterOpen: 2,
        current: "current",
        reused: "reused",
        focusedExistingInbox: "current",
        combinedFromSecond: "true",
        primaryLoads: 1,
      });
    }, 30_000);

    it.each([
      // The page leaves the inboxes, e.g. to sign out.
      "navigation",
      // A switch lands on sign-in because the session ended.
      "switch",
    ] as const)("loads every account in the background so switching never loads a page, signing out by %s", async (signOutBy) => {
      const proof = await launchInboxWarmSmoke(signOutBy);
      expect(proof).toEqual({
        results: {
          toSecond: "reused",
          toThirdSent: "reused",
          toAll: "reused",
          takeBack: "current",
          afterSignOut: "true",
        },
        applied: "?type=sent",
        // The reused All inbox, opened from the first account, writes new
        // mail from the account the user came from.
        allShownFrom: "third",
        // Taking back a click that is still loading tells it again.
        allShownFromAgain: "third",
        loads: {
          "/first/mail": 1,
          "/first/mail?accountScope=all": 1,
          "/second/mail": 1,
          "/third/mail": 1,
          [SLOW_INBOX_PATH]: 1,
          // Signed out: dropped without holding up the others or reloading.
          [SIGNED_OUT_INBOX_PATH]: 1,
        },
        loadedOneAtATime: true,
      });
    }, 30_000);

    // Finds the renderer to crash with `ps`.
    it.skipIf(process.platform === "win32")(
      "brings every inbox back after the shared renderer crashes",
      async () => {
        const proof = await launchInboxCrashSmoke();
        expect(proof).toEqual({
          // The open inbox reloads at once, not on the connection screen's retry.
          shownBackWithinMs: true,
          loads: { "/first/mail": 2, "/second/mail": 2, "/third/mail": 2 },
          rewarmedOneAtATime: true,
          switchAfterCrash: "reused",
        });
      },
      30_000,
    );

    it.skipIf(!existsSync(packagedBin))(
      "launches the linux-unpacked product binary without hosted Next",
      async () => {
        const payload = await launchLocalMailSmoke(packagedBin, [
          "--no-sandbox",
        ]);
        expect(payload.url).toContain("file:");
        expect(payload.url).toContain("renderer/index.html");
        expect(payload.url).not.toContain("getinboxzero.com");
        expect(payload.ready).toBe(true);
      },
      90_000,
    );
  },
);

async function launchInboxSwitchSmoke() {
  const userData = await mkdtemp(join(tmpdir(), "electron-inbox-switch-"));
  const visibilityFile = join(userData, "visibility.json");
  const smokeMain = join(userData, "smoke-main.mjs");
  const proof = Promise.withResolvers<{
    canceledPendingSwitch: boolean;
    current: string | null;
    reused: string | null;
    focusedExistingInbox: string | null;
    combinedFromSecond: string | null;
    primaryLoads: number;
  }>();
  const pendingSwitchCheck = Promise.withResolvers<boolean>();
  let primaryLoads = 0;
  let secondaryLoads = 0;
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (url.pathname === "/pending-switch-check") {
      if (request.method === "POST") {
        pendingSwitchCheck.resolve(url.searchParams.get("canceled") === "true");
        response.end();
      } else {
        pendingSwitchCheck.promise
          .then((canceled) => response.end(String(canceled)))
          .catch(() => response.destroy());
      }
      return;
    }
    if (url.pathname === "/proof") {
      response.end("ok");
      proof.resolve({
        canceledPendingSwitch:
          url.searchParams.get("canceledPendingSwitch") === "true",
        current: url.searchParams.get("current"),
        reused: url.searchParams.get("reused"),
        focusedExistingInbox: url.searchParams.get("focusedExistingInbox"),
        combinedFromSecond: url.searchParams.get("combinedFromSecond"),
        primaryLoads,
      });
      return;
    }

    response.setHeader("Content-Type", "text/html");
    const combined = url.searchParams.get("accountScope") === "all";
    if (url.pathname === "/first/mail") {
      if (combined) {
        response.end(`<script type="module">
          const desktop = window.inboxZeroDesktop;
          desktop.signalReady();
          desktop.signalInboxReady("first");
          await desktop.switchInbox("/second/mail");
        </script>`);
        return;
      }
      primaryLoads++;
      response.end(`<script type="module">
        const desktop = window.inboxZeroDesktop;
        desktop.signalReady();
        desktop.signalInboxReady("first");
        history.replaceState(null, "", "/first/mail?type=inbox&thread-id=open-thread");
        await desktop.switchInbox("/first/mail?accountScope=all");
      </script>`);
    } else if (url.pathname === "/second/mail" && combined) {
      response.end(`<script>
        localStorage.setItem("combined-page-loaded", "true");
      </script>`);
    } else if (url.pathname === "/second/mail") {
      if (++secondaryLoads > 1) {
        response.end("Second inbox in a separate window");
        return;
      }
      response.end(`<script type="module">
        const desktop = window.inboxZeroDesktop;
        desktop.signalReady();
        desktop.signalInboxReady("first");
        desktop.signalInboxReady("second");
        const current = await desktop.switchInbox("/second/mail");
        const reused = await desktop.switchInbox("/first/mail?type=inbox");
        window.open("/second/mail");
        const focusedExistingInbox = await desktop.switchInbox("/second/mail");
        const combinedLoaded = new Promise(resolve => {
          window.addEventListener("storage", event => {
            if (event.key === "combined-page-loaded") resolve();
          });
        });
        // A search the loaded All inbox does not show yet loads a new view.
        const combinedFromSecond = await desktop.switchInbox("/second/mail?accountScope=all&q=pending");
        await combinedLoaded;
        await desktop.openWindow("/second/mail");
        desktop.signalInboxReady("pending-switch-check");
        const canceledPendingSwitch = await fetch("/pending-switch-check").then(response => response.text());
        await desktop.switchInbox("/first/mail?type=inbox");
        await desktop.openWindow("/second/mail");
        desktop.signalInboxReady("separate-window-check");
        await fetch("/proof?" + new URLSearchParams({ current, reused, focusedExistingInbox, combinedFromSecond, canceledPendingSwitch }));
      </script>`);
    } else {
      response.writeHead(404).end();
    }
  });
  let child: ReturnType<typeof spawn> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Missing inbox test server address");
    const origin = `http://127.0.0.1:${address.port}`;
    await writeFile(
      join(userData, "windows.json"),
      JSON.stringify([{ url: `${origin}/first/mail` }]),
    );
    await writeFile(
      smokeMain,
      `import ${JSON.stringify(pathToFileURL(join(desktopRoot, "dist/main.js")).href)};
      import { BaseWindow, WebContentsView, ipcMain, webContents } from "electron";
      import { once } from "node:events";
      import { writeFileSync } from "node:fs";
      const visibility = {};
      ipcMain.on("desktop:inbox-ready", (event, accountId) => {
        if (new URL(event.sender.getURL()).pathname !== "/second/mail") return;
        if (accountId === "pending-switch-check") {
          const senderUrl = event.sender.getURL();
          const combinedUrl = new URL("/second/mail?accountScope=all&q=pending", senderUrl).href;
          const combined = webContents.getAllWebContents()
            .find(contents => !contents.isDestroyed() && contents.getURL() === combinedUrl);
          const canceled = combined
            ? once(combined, "destroyed", { signal: AbortSignal.timeout(1000) }).then(() => true, () => false)
            : Promise.resolve(true);
          void canceled.then(result => {
            const checkUrl = new URL("/pending-switch-check", senderUrl);
            checkUrl.searchParams.set("canceled", String(result));
            return fetch(checkUrl, { method: "POST" });
          }).catch(() => {});
          return;
        }
        if (accountId === "separate-window-check") {
          visibility.windowCountAfterOpen = BaseWindow.getAllWindows().length;
          writeFileSync(${JSON.stringify(visibilityFile)}, JSON.stringify(visibility));
          return;
        }
        const visiblePaths = BaseWindow.getAllWindows()
          .filter(window => window.isVisible())
          .flatMap(window => window.contentView.children)
          .filter(view => view instanceof WebContentsView && view.getVisible())
          .map(view => {
            const url = new URL(view.webContents.getURL());
            return url.pathname + url.search;
          });
        if (accountId === "first") visibility.visibleBeforeReady = visiblePaths;
        if (accountId === "second") visibility.visibleAfterReady = visiblePaths;
      });`,
    );
    child = spawn(
      ...electronCommand(electronBinaryPath, [
        `--user-data-dir=${userData}`,
        "--no-sandbox",
        smokeMain,
      ]),
      {
        cwd: desktopRoot,
        detached: process.platform === "linux",
        env: {
          ...process.env,
          INBOX_ZERO_APP_URL: origin,
          INBOX_ZERO_LOCAL_MAIL: "0",
          INBOX_ZERO_LOCAL_MAIL_SMOKE: "0",
        },
        stdio: "ignore",
      },
    );
    const exited = new Promise<never>((_resolve, reject) => {
      child?.once("error", reject);
      child?.once("exit", (code) =>
        reject(
          new Error(`Desktop inbox test exited before reporting: ${code}`),
        ),
      );
    });
    const timeout = AbortSignal.timeout(15_000);
    const timedOut = new Promise<never>((_resolve, reject) => {
      timeout.addEventListener("abort", () =>
        reject(new Error("Desktop inbox test did not report")),
      );
    });
    const result = await Promise.race([proof.promise, exited, timedOut]);
    const visibility = await vi.waitFor(async () =>
      JSON.parse(await readFile(visibilityFile, "utf8")),
    );
    return { ...result, ...visibility };
  } finally {
    server.closeAllConnections();
    server.close();
    if (child) await stopInboxSwitchSmoke(child);
    await rm(userData, { recursive: true, force: true, maxRetries: 10 });
  }
}

const WARM_INBOX_PATHS = [
  "/first/mail?accountScope=all",
  "/first/mail",
  "/second/mail",
  "/third/mail",
];

// An account whose inbox redirects to sign-in, queued before the others.
const SIGNED_OUT_INBOX_PATH = "/signed-out/mail";
const SLOW_INBOX_PATH = "/slow/mail";

async function launchInboxWarmSmoke(signOutBy: "navigation" | "switch") {
  const userData = await mkdtemp(join(tmpdir(), "electron-inbox-warm-"));
  const smokeMain = join(userData, "smoke-main.mjs");
  const loads: Record<string, number> = {};
  const loadTimes = new Map<
    string,
    { requestedAt: number; readyAt?: number }
  >();
  const results: Record<string, string> = {};
  let applied: string | null = null;
  let allShownFrom: string | null = null;
  let allShownFromAgain: string | null = null;
  const plan = [
    { page: "first", path: "/second/mail", key: "toSecond" },
    { page: "second", path: "/third/mail?type=sent", key: "toThirdSent" },
    { page: "third", path: "/second/mail?accountScope=all", key: "toAll" },
    // The All page clicks an inbox that never loads, then clicks All again.
    { page: "all", takeBack: true, key: "takeBack" },
    // The All page signs out, and the next sign-in's first switch loads anew.
    { page: "all", signOut: true, key: "afterSignOut" },
  ];
  let loadsBeforeSignOut: Record<string, number> = {};
  let signedOut = false;
  // Pages that have told the shell they are ready, so switches can reuse them.
  const shellReady = new Set<string>();
  let step = 0;
  const waitingTurns = new Map<string, (path: unknown) => void>();
  const proof = Promise.withResolvers<{
    results: Record<string, string>;
    applied: string | null;
    allShownFrom: string | null;
    allShownFromAgain: string | null;
    loads: Record<string, number>;
    loadedOneAtATime: boolean;
  }>();
  const advance = () => {
    if (
      loadTimes.size < 4 ||
      [...loadTimes.values()].some((load) => !load.readyAt) ||
      shellReady.size < 4
    )
      return;
    const next = plan[step];
    if (next && Object.keys(results).length === step) {
      const respond = waitingTurns.get(next.page);
      if (!respond) return;
      waitingTurns.delete(next.page);
      step++;
      if ("signOut" in next) {
        loadsBeforeSignOut = { ...loads };
        signedOut = true;
      }
      respond(next);
      return;
    }
    if (
      !next &&
      Object.keys(results).length === plan.length &&
      applied &&
      allShownFrom &&
      allShownFromAgain
    ) {
      // Background loads start in request order, each after the last is ready.
      const warmed = [...loadTimes.entries()]
        .filter(([path]) => path !== "/first/mail")
        .map(([, load]) => load)
        .sort((a, b) => a.requestedAt - b.requestedAt);
      proof.resolve({
        results,
        applied,
        allShownFrom,
        allShownFromAgain,
        loads: loadsBeforeSignOut,
        loadedOneAtATime: warmed.every(
          (load, index) =>
            index === 0 || load.requestedAt >= (warmed[index - 1].readyAt ?? 0),
        ),
      });
    }
  };
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const page = url.searchParams.get("page") ?? "";
    if (url.pathname === "/ready") {
      const load = loadTimes.get(page);
      if (load) load.readyAt ??= Date.now();
      response.end();
      advance();
      return;
    }
    if (url.pathname === "/shell-ready") {
      shellReady.add(page);
      response.end();
      advance();
      return;
    }
    if (url.pathname === "/turn") {
      waitingTurns.set(page, (body) => response.end(JSON.stringify(body)));
      advance();
      return;
    }
    if (url.pathname === "/report") {
      const key = url.searchParams.get("key") ?? "";
      const value = url.searchParams.get("value") ?? "";
      if (key === "applied") applied = value;
      else if (key === "allShownFrom") {
        if (allShownFrom === null) allShownFrom = value;
        else allShownFromAgain = value;
      } else results[key] = value;
      response.end();
      advance();
      return;
    }
    const requested = url.pathname + url.search;
    if (/^\/[^/]+\/mail$/.test(url.pathname))
      loads[requested] = (loads[requested] ?? 0) + 1;
    // Never answers, so a switch to it stays pending.
    if (url.pathname === SLOW_INBOX_PATH) return;
    if (url.pathname === SIGNED_OUT_INBOX_PATH) {
      response.writeHead(302, { Location: "/login" }).end();
      return;
    }
    // Signed out, the next account signs in to its inbox and switches.
    if (url.pathname === "/") {
      response.setHeader("Content-Type", "text/html");
      response.end(`<script>location.assign("/next-user/mail");</script>`);
      return;
    }
    if (url.pathname === "/next-user/mail") {
      response.setHeader("Content-Type", "text/html");
      response.end(`<script type="module">
        const result = await window.inboxZeroDesktop.switchInbox("/third/mail");
        await fetch("/report?" + new URLSearchParams({ key: "afterSignOut", value: String(result) }));
      </script>`);
      return;
    }
    if (url.pathname === "/login") {
      response.setHeader("Content-Type", "text/html");
      // After sign-out, the next account signs in to its inbox.
      response.end(
        signedOut
          ? `<script>location.assign("/next-user/mail");</script>`
          : "<p>Sign in</p>",
      );
      return;
    }
    // Only the inboxes the shell was asked to keep loaded are served, so the
    // page never echoes a request back.
    const path = WARM_INBOX_PATHS[WARM_INBOX_PATHS.indexOf(requested)];
    if (!path) {
      response.writeHead(404).end();
      return;
    }
    if (!loadTimes.has(path)) loadTimes.set(path, { requestedAt: Date.now() });
    const account = path.split("/")[1];
    const warm =
      path === "/first/mail"
        ? `desktop.warmInboxes(${JSON.stringify([WARM_INBOX_PATHS[0], SIGNED_OUT_INBOX_PATH, ...WARM_INBOX_PATHS.slice(1)])});`
        : "";
    response.setHeader("Content-Type", "text/html");
    response.end(`<script type="module">
      const desktop = window.inboxZeroDesktop;
      const page = ${JSON.stringify(path)};
      desktop.signalReady();
      desktop.onApplyInboxView((search) => fetch("/report?" + new URLSearchParams({ key: "applied", value: search })));
      desktop.onInboxShown(({ fromAccountId }) => {
        if (page.includes("accountScope") && fromAccountId)
          fetch("/report?" + new URLSearchParams({ key: "allShownFrom", value: fromAccountId }));
      });
      // Background pages take a moment to load, like a real inbox.
      await new Promise((resolve) => setTimeout(resolve, 150));
      // Reported before the shell hears it, so the next background load can't
      // reach this server ahead of the report.
      await fetch("/ready?" + new URLSearchParams({ page }));
      desktop.signalInboxReady(${JSON.stringify(account)});
      await fetch("/shell-ready?" + new URLSearchParams({ page }));
      ${warm}
      const name = ${JSON.stringify(path.includes("accountScope") ? "all" : account)};
      for (;;) {
        const turn = await fetch("/turn?" + new URLSearchParams({ page: name })).then((response) => response.json());
        if (turn.signOut) {
          ${
            signOutBy === "navigation"
              ? `location.assign("/");`
              : `desktop.switchInbox(${JSON.stringify(SIGNED_OUT_INBOX_PATH)});`
          }
          break;
        }
        if (turn.takeBack) {
          await desktop.switchInbox(${JSON.stringify(SLOW_INBOX_PATH)});
          const result = await desktop.switchInbox(page);
          await fetch("/report?" + new URLSearchParams({ key: turn.key, value: String(result) }));
        } else {
          const result = await desktop.switchInbox(turn.path);
          await fetch("/report?" + new URLSearchParams({ key: turn.key, value: String(result) }));
        }
      }
    </script>`);
  });
  let child: ReturnType<typeof spawn> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Missing inbox test server address");
    const origin = `http://127.0.0.1:${address.port}`;
    await writeFile(
      join(userData, "windows.json"),
      JSON.stringify([{ url: `${origin}/first/mail` }]),
    );
    await writeFile(
      smokeMain,
      `import ${JSON.stringify(pathToFileURL(join(desktopRoot, "dist/main.js")).href)};`,
    );
    child = spawn(
      ...electronCommand(electronBinaryPath, [
        `--user-data-dir=${userData}`,
        "--no-sandbox",
        smokeMain,
      ]),
      {
        cwd: desktopRoot,
        detached: process.platform === "linux",
        env: {
          ...process.env,
          INBOX_ZERO_APP_URL: origin,
          INBOX_ZERO_LOCAL_MAIL: "0",
          INBOX_ZERO_LOCAL_MAIL_SMOKE: "0",
        },
        stdio: "ignore",
      },
    );
    const exited = new Promise<never>((_resolve, reject) => {
      child?.once("error", reject);
      child?.once("exit", (code) =>
        reject(new Error(`Desktop warm test exited before reporting: ${code}`)),
      );
    });
    const timeout = AbortSignal.timeout(20_000);
    const timedOut = new Promise<never>((_resolve, reject) => {
      timeout.addEventListener("abort", () =>
        reject(
          new Error(
            `Desktop warm test did not report: ${JSON.stringify({ loads, results, applied, allShownFrom, allShownFromAgain, step })}`,
          ),
        ),
      );
    });
    return await Promise.race([proof.promise, exited, timedOut]);
  } finally {
    server.closeAllConnections();
    server.close();
    if (child) await stopInboxSwitchSmoke(child);
    await rm(userData, { recursive: true, force: true, maxRetries: 10 });
  }
}

async function launchInboxCrashSmoke() {
  const userData = await mkdtemp(join(tmpdir(), "electron-inbox-crash-"));
  const smokeMain = join(userData, "smoke-main.mjs");
  const paths = ["/first/mail", "/second/mail", "/third/mail"];
  const loads: Record<string, number> = {};
  const requested: { page: string; at: number }[] = [];
  const ready: { page: string; at: number }[] = [];
  let crashedAt = Number.POSITIVE_INFINITY;
  const loaded = Promise.withResolvers<void>();
  const switched = Promise.withResolvers<string>();
  // The open inbox switches once every inbox is back after the crash.
  const heldTurns: ((crashed: string) => void)[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const page = url.searchParams.get("page") ?? "";
    if (url.pathname === "/ready") {
      ready.push({ page, at: Date.now() });
      response.end();
      const readyCount = ready.filter(({ at }) =>
        Number.isFinite(crashedAt) ? at > crashedAt : true,
      ).length;
      if (readyCount !== paths.length) return;
      loaded.resolve();
      if (Number.isFinite(crashedAt))
        for (const respond of heldTurns.splice(0)) respond("true");
      return;
    }
    if (url.pathname === "/turn") {
      const back = ready.filter(({ at }) => at > crashedAt).length;
      if (back === paths.length) response.end("true");
      else heldTurns.push((crashed) => response.end(crashed));
      return;
    }
    if (url.pathname === "/report") {
      switched.resolve(url.searchParams.get("value") ?? "");
      response.end();
      return;
    }
    const path = url.pathname;
    if (!paths.includes(path)) {
      response.writeHead(404).end();
      return;
    }
    loads[path] = (loads[path] ?? 0) + 1;
    requested.push({ page: path, at: Date.now() });
    const account = path.split("/")[1];
    response.setHeader("Content-Type", "text/html");
    response.end(`<script type="module">
      const desktop = window.inboxZeroDesktop;
      const page = ${JSON.stringify(path)};
      desktop.signalReady();
      await new Promise((resolve) => setTimeout(resolve, 150));
      await fetch("/ready?" + new URLSearchParams({ page }));
      desktop.signalInboxReady(${JSON.stringify(account)});
      if (page === "/first/mail") {
        desktop.warmInboxes(${JSON.stringify(paths)});
        await fetch("/turn");
        const result = await desktop.switchInbox("/second/mail");
        await fetch("/report?" + new URLSearchParams({ value: String(result) }));
      }
    </script>`);
  });
  let child: ReturnType<typeof spawn> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Missing inbox test server address");
    const origin = `http://127.0.0.1:${address.port}`;
    await writeFile(
      join(userData, "windows.json"),
      JSON.stringify([{ url: `${origin}/first/mail` }]),
    );
    await writeFile(
      smokeMain,
      `import ${JSON.stringify(pathToFileURL(join(desktopRoot, "dist/main.js")).href)};`,
    );
    child = spawn(
      ...electronCommand(electronBinaryPath, [
        `--user-data-dir=${userData}`,
        "--no-sandbox",
        smokeMain,
      ]),
      {
        cwd: desktopRoot,
        detached: process.platform === "linux",
        env: {
          ...process.env,
          INBOX_ZERO_APP_URL: origin,
          INBOX_ZERO_LOCAL_MAIL: "0",
          INBOX_ZERO_LOCAL_MAIL_SMOKE: "0",
        },
        stdio: "ignore",
      },
    );
    const exited = new Promise<never>((_resolve, reject) => {
      child?.once("error", reject);
      child?.once("exit", (code) =>
        reject(
          new Error(`Desktop crash test exited before reporting: ${code}`),
        ),
      );
    });
    const timeout = AbortSignal.timeout(25_000);
    const timedOut = new Promise<never>((_resolve, reject) => {
      timeout.addEventListener("abort", () =>
        reject(
          new Error(
            `Desktop crash test did not report: ${JSON.stringify({ loads, ready, crashedAt })}`,
          ),
        ),
      );
    });
    const run = async () => {
      await loaded.promise;
      crashedAt = Date.now();
      killRenderers(userData);
      const switchAfterCrash = await switched.promise;
      const afterCrash = <T extends { at: number }>(entries: T[]) =>
        entries.filter(({ at }) => at > crashedAt);
      const shownBack = afterCrash(ready).find(
        ({ page }) => page === "/first/mail",
      );
      const rewarms = afterCrash(requested)
        .filter(({ page }) => page !== "/first/mail")
        .map(({ page, at }) => ({
          at,
          readyAt:
            ready.find((entry) => entry.page === page && entry.at > at)?.at ??
            Number.POSITIVE_INFINITY,
        }));
      return {
        shownBackWithinMs: Boolean(
          shownBack && shownBack.at - crashedAt < 5000,
        ),
        loads,
        rewarmedOneAtATime: rewarms.every(
          (load, index) => index === 0 || load.at >= rewarms[index - 1].readyAt,
        ),
        switchAfterCrash,
      };
    };
    return await Promise.race([run(), exited, timedOut]);
  } finally {
    server.closeAllConnections();
    server.close();
    if (child) await stopInboxSwitchSmoke(child);
    await rm(userData, { recursive: true, force: true, maxRetries: 10 });
  }
}

// Inboxes share one renderer, so killing it is the crash a user would see.
function killRenderers(userData: string) {
  const { stdout } = spawnSync("ps", ["-axo", "pid=,command="], {
    encoding: "utf8",
  });
  const pids = stdout
    .split("\n")
    .filter(
      (line) => line.includes("--type=renderer") && line.includes(userData),
    )
    .map((line) => Number.parseInt(line.trim(), 10));
  if (pids.length === 0) throw new Error("Found no renderer to crash");
  for (const pid of pids) process.kill(pid, "SIGKILL");
}

async function stopInboxSwitchSmoke(child: ReturnType<typeof spawn>) {
  if (!child.pid) return;
  const pid = child.pid;
  const isGroup = process.platform === "linux";
  if (!isGroup && (child.exitCode !== null || child.signalCode !== null))
    return;
  const signal = (name: NodeJS.Signals | 0) => {
    try {
      return process.kill(isGroup ? -pid : pid, name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
      throw error;
    }
  };
  const waitForExit = () =>
    vi.waitFor(
      () => {
        if (
          isGroup
            ? signal(0)
            : child.exitCode === null && child.signalCode === null
        ) {
          throw new Error("Desktop inbox test process is still running");
        }
      },
      { timeout: 2000 },
    );
  // Killing the xvfb-run wrapper alone leaves Chromium helpers on Linux.
  signal("SIGTERM");
  try {
    await waitForExit();
  } catch {
    signal("SIGKILL");
    await waitForExit();
  }
}

async function launchLocalMailSmoke(binary: string, extraArgs: string[]) {
  const userData = await mkdtemp(join(tmpdir(), "electron-local-mail-user-"));
  await writeFile(
    join(userData, "windows.json"),
    JSON.stringify([
      {
        url: hostedMailUrl,
        bounds: { x: 0, y: 0, width: 1280, height: 840 },
        isMaximized: false,
      },
    ]),
  );
  const output = await runElectron(binary, extraArgs, userData);
  await rm(userData, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 200,
  });
  const line = output
    .split("\n")
    .find((item) => item.startsWith("ELECTRON_PACKAGED_LOCAL_MAIL "));
  return JSON.parse(
    line?.slice("ELECTRON_PACKAGED_LOCAL_MAIL ".length) ?? "{}",
  ) as { url?: string; ready?: boolean; engine?: boolean };
}

function runElectron(binary: string, extraArgs: string[], userData: string) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(
      ...electronCommand(binary, [`--user-data-dir=${userData}`, ...extraArgs]),
      {
        cwd: desktopRoot,
        env: {
          ...process.env,
          ELECTRON_ENABLE_LOGGING: "1",
          INBOX_ZERO_LOCAL_MAIL: "1",
          INBOX_ZERO_LOCAL_MAIL_SMOKE: "1",
        },
      },
    );
    let stdout = "";
    let stderr = "";
    let settled = false;
    const settle = (ok: boolean, code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ok) {
        // The smoke exits the app itself. Killing the xvfb-run wrapper early
        // leaves Electron's helpers writing into the profile the caller deletes.
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve(stdout);
          return;
        }
        const fallback = setTimeout(() => child.kill(), 10_000);
        child.once("exit", () => {
          clearTimeout(fallback);
          resolve(stdout);
        });
        return;
      }
      child.kill();
      reject(
        new Error(
          `electron packaged local mail exited ${code}\n${stdout}\n${stderr}`,
        ),
      );
    };
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
      if (stdout.includes("ELECTRON_PACKAGED_LOCAL_MAIL")) settle(true, 0);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const timer = setTimeout(() => {
      settle(false, null);
    }, 70_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    child.on("close", (code) => {
      if (stdout.includes("ELECTRON_PACKAGED_LOCAL_MAIL")) {
        settle(true, code);
        return;
      }
      settle(false, code);
    });
  });
}
