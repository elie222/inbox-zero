import type { WebContents } from "electron";

const NAVIGATION_TIMEOUT_MS = 15_000;
// Measured from commit, so it covers subresources and hydration. A page that
// is still downloading gets more time on slow links, up to the cap.
const BOOT_CHECK_INTERVAL_MS = 30_000;
const MAX_BOOT_CHECKS = 3;
const FIRST_RETRY_DELAY_MS = 10_000;
const MAX_RETRY_DELAY_MS = 2 * 60_000;
const MAX_REPORTED_PATHS = 10;
const CONTENT_TYPE_TIMEOUT_MS = 5000;
// A page that crashes again this soon after reloading would crash in a loop.
const CRASH_LOOP_MS = 60_000;

export type DesktopBootFailure = {
  reason: "timeout" | "stylesheet-failed";
  attempt: number;
  documentFinished: boolean;
  stillLoading: boolean;
  failedRequests: Record<string, number>;
  netErrors: string[];
  failedPaths: string[];
};

type RequestFailures = {
  failedRequests: Record<string, number>;
  netErrors: Set<string>;
  failedPaths: string[];
};

type RecoveryPhase =
  | { kind: "idle" }
  | { kind: "navigating"; timer: ReturnType<typeof setTimeout> | undefined }
  | {
      kind: "booting";
      generation: number;
      documentFinished: boolean;
      bootChecks: number;
      requestFailures: RequestFailures;
      timer: ReturnType<typeof setTimeout> | undefined;
    }
  | { kind: "booted" }
  | {
      kind: "crashed";
      immediate: ReturnType<typeof setImmediate> | undefined;
    }
  | {
      kind: "recovery";
      awaitingRecoveryNavigation: boolean;
      timer: ReturnType<typeof setTimeout>;
    }
  | { kind: "disposed" };

/**
 * Keeps a window on the hosted app from getting stuck. A load only counts once
 * the web app signals it has hydrated (`markReady`): a document fetched while
 * the network is half-up can finish loading without its scripts or
 * stylesheets, which leaves an unstyled, dead page. Failures show a local
 * recovery page and retry with backoff.
 */
export function installDesktopLoadRecovery(
  contents: WebContents,
  {
    appOrigin,
    getStartUrl,
    onBootFailure,
  }: {
    appOrigin: string;
    getStartUrl: () => string;
    onBootFailure: (failure: DesktopBootFailure) => void;
  },
) {
  let targetUrl = getStartUrl();
  let phase: RecoveryPhase = { kind: "idle" };
  let nextGeneration = 0;
  let failedAttempts = 0;
  let lastCrashAt = Number.NEGATIVE_INFINITY;

  function clearPhaseTimer(current: RecoveryPhase) {
    if (
      current.kind === "navigating" ||
      current.kind === "booting" ||
      current.kind === "recovery"
    ) {
      clearTimeout(current.timer);
    } else if (current.kind === "crashed") {
      clearImmediate(current.immediate);
    }
  }

  function transition(next: RecoveryPhase) {
    if (phase.kind === "disposed") {
      clearPhaseTimer(next);
      return;
    }
    clearPhaseTimer(phase);
    phase = next;
  }

  function showRecovery() {
    if (phase.kind === "disposed" || contents.isDestroyed()) return;
    const delay = getRetryDelay(failedAttempts);
    failedAttempts++;
    transition({
      kind: "recovery",
      awaitingRecoveryNavigation: true,
      timer: setTimeout(retryLoad, delay),
    });
    contents.loadURL(getDesktopRecoveryPage(targetUrl)).catch(() => {});
  }

  function failBoot(reason: DesktopBootFailure["reason"]) {
    if (phase.kind !== "booting") return;
    onBootFailure({
      reason,
      attempt: failedAttempts + 1,
      documentFinished: phase.documentFinished,
      stillLoading: contents.isLoading(),
      failedRequests: phase.requestFailures.failedRequests,
      netErrors: [...phase.requestFailures.netErrors],
      failedPaths: phase.requestFailures.failedPaths,
    });
    contents.stop();
    showRecovery();
  }

  function checkBoot() {
    if (phase.kind !== "booting") return;
    phase.timer = undefined;
    phase.bootChecks++;
    if (contents.isLoading() && phase.bootChecks < MAX_BOOT_CHECKS) {
      phase.timer = setTimeout(checkBoot, BOOT_CHECK_INTERVAL_MS);
      return;
    }
    // Route handlers on the app origin (JSON, files) never mount the web app,
    // so they can't signal. Only the renderer knows what it committed.
    const generation = phase.generation;
    readContentType(contents).then((contentType) => {
      if (
        contents.isDestroyed() ||
        phase.kind !== "booting" ||
        phase.generation !== generation
      ) {
        return;
      }
      if (contentType === null || contentType === "text/html") {
        failBoot("timeout");
        return;
      }
      markBooted();
    });
  }

  function markBooted() {
    if (phase.kind === "disposed") return;
    transition({ kind: "booted" });
    failedAttempts = 0;
  }

  function retryLoad() {
    if (phase.kind !== "disposed" && !contents.isDestroyed()) {
      contents.loadURL(targetUrl).catch(() => {});
    }
  }

  contents.on(
    "did-start-navigation",
    ({ url, isSameDocument, isMainFrame }) => {
      if (phase.kind === "disposed" || !isMainFrame) return;
      if (isAppUrl(url, appOrigin)) {
        targetUrl = url;
        if (isSameDocument) return;
        transition({
          kind: "navigating",
          timer: setTimeout(() => {
            contents.stop();
            showRecovery();
          }, NAVIGATION_TIMEOUT_MS),
        });
        return;
      }
      // Reloading the local recovery page from View > Reload should retry the app.
      if (phase.kind === "recovery" && url.startsWith("data:text/html")) {
        if (phase.awaitingRecoveryNavigation) {
          phase.awaitingRecoveryNavigation = false;
          return;
        }
        clearTimeout(phase.timer);
        phase.timer = setTimeout(retryLoad, 0);
        return;
      }
      if (!isSameDocument && phase.kind === "navigating") {
        // Disarm the app navigation timeout when a pending app load redirects
        // to an external origin (e.g. OAuth) before commit. Keep
        // `booting`/`booted` intact until `did-navigate` commits in case
        // `will-navigate` cancels the external navigation.
        transition({ kind: "idle" });
      }
    },
  );
  // Fires only for main-frame, cross-document commits. Arming here rather than
  // at navigation start means a ready signal from the outgoing document can't
  // count for the new one. From here the boot watchdog, which tolerates a slow
  // but progressing page, replaces the navigation timeout.
  contents.on("did-navigate", (_event, url) => {
    if (phase.kind === "disposed") return;
    if (!isAppUrl(url, appOrigin)) {
      if (phase.kind === "recovery" && url.startsWith("data:text/html")) {
        return;
      }
      // Leaving the app origin (e.g. OAuth login) disarms app-origin watchdogs
      // so stale timers cannot replace the external page with recovery.
      transition({ kind: "idle" });
      return;
    }
    transition({
      kind: "booting",
      generation: ++nextGeneration,
      documentFinished: false,
      bootChecks: 0,
      requestFailures: emptyRequestFailures(),
      timer: setTimeout(checkBoot, BOOT_CHECK_INTERVAL_MS),
    });
  });
  contents.on(
    "did-fail-load",
    (_event, code, _description, url, isMainFrame) => {
      // Chromium aborts superseded navigations; images and iframes must never
      // replace an otherwise usable inbox with the recovery screen.
      if (
        phase.kind === "disposed" ||
        !isMainFrame ||
        code === -3 ||
        !isAppUrl(url, appOrigin)
      ) {
        return;
      }
      targetUrl = url;
      showRecovery();
    },
  );
  contents.on("did-finish-load", () => {
    if (phase.kind === "navigating") {
      clearTimeout(phase.timer);
      phase.timer = undefined;
    } else if (phase.kind === "booting") {
      phase.documentFinished = true;
    }
  });
  // A crash is not the network, so the page comes straight back where it was
  // rather than on the connection screen.
  contents.on("render-process-gone", () => {
    if (phase.kind === "disposed") return;
    const crashedAt = Date.now();
    const crashLoop = crashedAt - lastCrashAt < CRASH_LOOP_MS;
    lastCrashAt = crashedAt;
    if (crashLoop) {
      showRecovery();
      return;
    }
    // Leaving `booting`/`booted` invalidates any in-flight boot check and
    // ensures `retryIfNotBooted` knows the crashed page is no longer booted.
    transition({
      kind: "crashed",
      // After this crash's other listeners, which may close the page instead.
      immediate: setImmediate(retryLoad),
    });
  });
  contents.once("destroyed", () => transition({ kind: "disposed" }));

  return {
    /** For a page being closed, which may not report itself destroyed yet. */
    dispose() {
      transition({ kind: "disposed" });
    },
    markReady() {
      if (phase.kind !== "booting") return;
      // Scripts can hydrate without the CSS, which still leaves the app unusable.
      if (phase.requestFailures.failedRequests.stylesheet) {
        failBoot("stylesheet-failed");
        return;
      }
      markBooted();
    },
    recordRequestError(details: {
      resourceType: string;
      url: string;
      error: string;
    }) {
      if (phase.kind !== "booting" || details.error === "net::ERR_ABORTED") {
        return;
      }
      const { failedRequests, netErrors, failedPaths } = phase.requestFailures;
      failedRequests[details.resourceType] =
        (failedRequests[details.resourceType] ?? 0) + 1;
      netErrors.add(details.error);
      const blocksBoot =
        details.resourceType === "script" ||
        details.resourceType === "stylesheet";
      if (blocksBoot && failedPaths.length < MAX_REPORTED_PATHS) {
        failedPaths.push(URL.parse(details.url)?.pathname ?? "");
      }
    },
    /** For moments the network likely came back, such as waking from sleep. */
    retryIfNotBooted() {
      if (
        phase.kind === "disposed" ||
        phase.kind === "booted" ||
        contents.isDestroyed()
      ) {
        return;
      }
      if (
        phase.kind !== "recovery" &&
        !isAppUrl(contents.getURL(), appOrigin)
      ) {
        return;
      }
      transition({ kind: "idle" });
      retryLoad();
    },
  };
}

function getDesktopRecoveryPage(targetUrl: string) {
  const href = targetUrl
    .replace(/&/gu, "&amp;")
    .replace(/"/gu, "&quot;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;");
  return `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Inbox Zero</title><style>
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #fafafa; color: #18181b; font: 16px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; }
main { max-width: 420px; padding: 40px; text-align: center; }
h1 { font-size: 24px; letter-spacing: -.5px; } p { color: #52525b; line-height: 1.6; }
a { display: inline-block; margin: 16px 0; padding: 12px 24px; background: #18181b; color: white; border-radius: 8px; text-decoration: none; }
small { display: block; color: #71717a; }
</style></head><body><main><h1>Connecting to Inbox Zero</h1>
<p>We couldn't load your mailbox. Check your connection. We'll retry automatically.</p>
<a href="${href}">Retry now</a><small>You can also use View → Reload.</small>
</main></body></html>`)}`;
}

function isAppUrl(url: string, origin: string) {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

function emptyRequestFailures() {
  return {
    failedRequests: {} as Record<string, number>,
    netErrors: new Set<string>(),
    failedPaths: [] as string[],
  };
}

function getRetryDelay(failedAttempts: number) {
  return Math.min(
    FIRST_RETRY_DELAY_MS * 2 ** failedAttempts,
    MAX_RETRY_DELAY_MS,
  );
}

// A hung renderer never answers; treat that like an HTML page that didn't boot.
function readContentType(contents: WebContents): Promise<string | null> {
  return Promise.race([
    contents
      .executeJavaScript("document.contentType")
      .then((value: unknown) => (typeof value === "string" ? value : null))
      .catch(() => null),
    new Promise<null>((resolve) =>
      setTimeout(() => resolve(null), CONTENT_TYPE_TIMEOUT_MS),
    ),
  ]);
}
