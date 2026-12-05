import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  app,
  BaseWindow,
  ipcMain,
  session,
  WebContentsView,
  webContents,
  type WebContents,
} from "electron";

// Drives the real desktop main process against a hosted web app, the way a
// user clicks through the account tabs, and reports what each switch cost.

type BenchAccount = { id: string; email: string };
type StorageCookie = {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: "Strict" | "Lax" | "None";
};

const PARTITION = "persist:inbox-zero";
const ALL_ACCOUNTS_LABEL = "All accounts";
const READY_TIMEOUT_MS = 120_000;
const SWITCH_TIMEOUT_MS = 20_000;
const SHOWN_TIMEOUT_MS = 8000;
// Time a user spends on an inbox before clicking the next tab.
const DWELL_MS = 400;

const appOrigin = new URL(requiredEnv("INBOX_ZERO_APP_URL")).origin;
const accounts = JSON.parse(requiredEnv("BENCH_ACCOUNTS")) as BenchAccount[];
const warmUpTimeoutMs = Number(process.env.BENCH_WARM_UP_TIMEOUT_MS ?? 60_000);
const networkDelayMs = Number(process.env.BENCH_NETWORK_DELAY_MS ?? 0);
const userData = requiredEnv("ELECTRON_USER_DATA");
app.setPath("userData", userData);

const readyContents = new Set<number>();
const pageLoads: { url: string; at: number }[] = [];

ipcMain.on("desktop:inbox-ready", (event) => {
  readyContents.add(event.sender.id);
});
app.on("web-contents-created", (_event, contents) => {
  contents.on("did-start-navigation", (details) => {
    if (!details.isMainFrame || details.isSameDocument) return;
    readyContents.delete(contents.id);
    pageLoads.push({ url: details.url, at: Date.now() });
  });
});

run().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  app.exit(1);
});

async function run() {
  const primary = accounts[0];
  if (!primary) throw new Error("BENCH_ACCOUNTS is empty");
  writeFileSync(
    join(userData, "windows.json"),
    JSON.stringify([{ url: `${appOrigin}/${primary.id}/mail` }]),
  );
  await app.whenReady();
  await injectAppCookies(requiredEnv("ELECTRON_STORAGE_STATE"));
  await import(pathToFileURL(requiredEnv("DESKTOP_MAIN")).href);

  const window = await waitFor(
    () => BaseWindow.getAllWindows()[0],
    READY_TIMEOUT_MS,
    "the desktop window never opened",
  );
  const launchedAt = Date.now();
  await waitFor(
    () => {
      const active = activeContents(window);
      return active && readyContents.has(active.id) ? active : undefined;
    },
    READY_TIMEOUT_MS,
    "the first inbox never reported ready",
  );
  const firstInboxMs = Date.now() - launchedAt;

  const targets = [
    { label: ALL_ACCOUNTS_LABEL, matches: isCombinedUrl },
    ...accounts.map((account) => ({
      label: account.email,
      matches: (url: string) =>
        !isCombinedUrl(url) && accountIdOf(url) === account.id,
    })),
  ];
  const warmStartedAt = Date.now();
  const warmed = await waitFor(
    () => {
      const ready = targets.filter((target) =>
        loadedContents().some(
          (contents) =>
            readyContents.has(contents.id) && target.matches(contents.getURL()),
        ),
      ).length;
      return ready === targets.length ? ready : undefined;
    },
    warmUpTimeoutMs,
    "",
  ).catch(() => null);
  const warmUpMs = warmed === null ? null : Date.now() - warmStartedAt;
  process.stderr.write(
    `ACCOUNT_SWITCH_WARM ${JSON.stringify({ firstInboxMs, warmUpMs })}\n`,
  );
  const warmedInboxes = targets.filter((target) =>
    loadedContents().some(
      (contents) =>
        readyContents.has(contents.id) && target.matches(contents.getURL()),
    ),
  ).length;
  await delay(1000);

  if (networkDelayMs > 0) {
    // Any switch that waits on the app server now takes at least this long,
    // so a network wait shows up as a clear failure instead of noise.
    session
      .fromPartition(PARTITION)
      .webRequest.onBeforeRequest(
        { urls: [`${appOrigin}/*`] },
        (_details, callback) => {
          setTimeout(() => callback({}), networkDelayMs);
        },
      );
  }

  // Two passes in tab order, then one in reverse, starting after the open tab.
  const order = [...targets.slice(2), targets[0], targets[1]];
  const sequence = [
    ...order,
    ...order,
    ...[...order].reverse().slice(1),
  ].filter(Boolean) as typeof targets;
  const loadsBefore = pageLoads.length;
  const switches = [];
  for (const target of sequence) {
    await delay(DWELL_MS);
    const step = await switchTo(window, target);
    process.stderr.write(`ACCOUNT_SWITCH_STEP ${JSON.stringify(step)}\n`);
    switches.push(step);
  }
  const pageLoadsDuringSwitching = pageLoads
    .slice(loadsBefore)
    .map((load) => new URL(load.url).pathname + new URL(load.url).search);

  const metrics = app.getAppMetrics();
  const renderers = metrics.filter((metric) => metric.type === "Tab");
  const toMb = (kb: number) => Math.round(kb / 1024);
  const summary = {
    electron: process.versions.electron,
    accounts: accounts.length,
    firstInboxMs,
    warmUpMs,
    warmedInboxes,
    expectedInboxes: targets.length,
    switches,
    pageLoadsDuringSwitching,
    memory: {
      renderers: renderers.length,
      rendererMb: toMb(
        renderers.reduce(
          (sum, metric) => sum + metric.memory.workingSetSize,
          0,
        ),
      ),
      totalMb: toMb(
        metrics.reduce((sum, metric) => sum + metric.memory.workingSetSize, 0),
      ),
    },
  };
  process.stderr.write(
    `ACCOUNT_SWITCH_SUMMARY ${JSON.stringify({ ...summary, switches: undefined })}\n`,
  );
  process.stdout.write(`ACCOUNT_SWITCH_BENCH ${JSON.stringify(summary)}\n`);
  app.exit(0);
}

async function switchTo(
  window: BaseWindow,
  target: { label: string; matches: (url: string) => boolean },
) {
  const source = activeContents(window);
  if (!source) throw new Error("No active inbox to switch from");
  const loadsBefore = pageLoads.length;
  // Watched from before the click: the shell swaps views as soon as the
  // request arrives, while the page that was clicked may still be busy.
  const swapped = waitFor(
    () => {
      const active = activeContents(window);
      return active && target.matches(active.getURL())
        ? { contents: active, at: Date.now() }
        : undefined;
    },
    SWITCH_TIMEOUT_MS,
    `Switching to ${target.label} never showed its inbox`,
  );
  const clickedAt = (await source.executeJavaScript(`(() => {
    const tabs = document.querySelectorAll('nav[aria-label="Accounts"] button');
    const tab = [...tabs].find((button) =>
      (button.getAttribute("aria-label") ?? button.title) === ${JSON.stringify(target.label)});
    if (!tab) return null;
    const clickedAt = Date.now();
    tab.click();
    return clickedAt;
  })()`)) as number | null;
  if (clickedAt === null)
    throw new Error(`No account tab labelled ${target.label}`);

  const { contents: shownContents, at: swappedAt } = await swapped;
  // Shown means the tab reads as selected over the conversation list; the
  // next animation frame, when one comes, marks when it reached the screen.
  const shown =
    (await shownContents.executeJavaScript(`new Promise((resolve) => {
    const label = ${JSON.stringify(target.label)};
    const startedAt = Date.now();
    const deadline = Date.now() + ${SHOWN_TIMEOUT_MS};
    const read = () => {
      const current = [...document.querySelectorAll('nav[aria-label="Accounts"] button')]
        .find((button) => button.getAttribute("aria-current") === "page");
      return {
        currentLabel: current ? (current.getAttribute("aria-label") ?? current.title) : null,
        rows: document.querySelectorAll('[role="option"]').length,
        list: Boolean(document.querySelector('[role="listbox"]')),
      };
    };
    const poll = () => {
      const state = read();
      const ready = state.currentLabel === label && state.list && state.rows > 0;
      if (!ready && Date.now() < deadline) {
        setTimeout(poll, 2);
        return;
      }
      const readyAt = Date.now();
      let settled = false;
      const finish = (painted) => {
        if (settled) return;
        settled = true;
        resolve({ ...state, at: painted ? Date.now() : readyAt, painted, startedAt, readyAt });
      };
      requestAnimationFrame(() => finish(true));
      setTimeout(() => finish(false), 100);
    };
    poll();
  })`)) as {
      at: number;
      startedAt: number;
      readyAt: number;
      painted: boolean;
      currentLabel: string | null;
      rows: number;
    };

  return {
    target: target.label,
    ms: shown.at - clickedAt,
    swapMs: swappedAt - clickedAt,
    // When the target page got to run this check, and when its list was ready.
    checkStartMs: shown.startedAt - clickedAt,
    readyMs: shown.readyAt - clickedAt,
    painted: shown.painted,
    selected: shown.currentLabel === target.label,
    rows: shown.rows,
    pageLoads: pageLoads.length - loadsBefore,
  };
}

function activeContents(window: BaseWindow): WebContents | undefined {
  const views = window.contentView.children.filter(
    (view): view is WebContentsView => view instanceof WebContentsView,
  );
  return views.at(-1)?.webContents;
}

// Inactive inboxes are not attached to the window, so read every page.
function loadedContents() {
  return webContents
    .getAllWebContents()
    .filter((contents) => !contents.isDestroyed());
}

function isCombinedUrl(url: string) {
  return URL.parse(url)?.searchParams.get("accountScope") === "all";
}

function accountIdOf(url: string) {
  const parsed = URL.parse(url);
  if (parsed?.origin !== appOrigin) return null;
  return /^\/([^/]+)\/mail\/?$/.exec(parsed.pathname)?.[1] ?? null;
}

async function injectAppCookies(storageStatePath: string) {
  const parsed = JSON.parse(readFileSync(storageStatePath, "utf8")) as {
    cookies?: StorageCookie[];
  };
  const host = new URL(appOrigin).hostname;
  const ses = session.fromPartition(PARTITION);
  for (const cookie of parsed.cookies ?? []) {
    const domain = cookie.domain.replace(/^\./u, "");
    if (domain !== host && !host.endsWith(`.${domain}`)) continue;
    await ses.cookies.set({
      url: appOrigin,
      name: cookie.name,
      value: cookie.value,
      path: cookie.path || "/",
      httpOnly: cookie.httpOnly,
      secure: cookie.secure,
      sameSite:
        cookie.sameSite === "Strict"
          ? "strict"
          : cookie.sameSite === "None"
            ? "no_restriction"
            : "lax",
      ...(cookie.expires > 0 ? { expirationDate: cookie.expires } : {}),
    });
  }
}

async function waitFor<T>(
  read: () => T | undefined,
  timeoutMs: number,
  message: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(message || "timed out");
    await delay(2);
  }
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function requiredEnv(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}
