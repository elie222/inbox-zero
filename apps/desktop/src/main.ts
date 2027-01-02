import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  app,
  BaseWindow,
  clipboard,
  dialog,
  ipcMain,
  nativeTheme,
  net,
  Notification,
  powerMonitor,
  screen,
  session,
  shell,
  utilityProcess,
  WebContentsView,
  type Session,
  type WebContents,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from "electron";
import {
  type DesktopBootFailure,
  installDesktopLoadRecovery,
} from "./load-recovery";
import { createAccountOrderRefresh } from "./account-order";
import { observeAccountOrderSaves } from "./account-order-save";
import { configureDesktopApplicationMenu } from "./application-menu";
import { installDesktopContextMenu } from "./context-menu";
import { recordDesktopDiagnostics } from "./diagnostics";
import {
  checkForDesktopUpdatesManually,
  installDownloadedDesktopUpdate,
  type DesktopDownloadProgress,
  logDesktopUpdateError,
  startDesktopAutoUpdate,
} from "./auto-update";
import {
  DESKTOP_PROTOCOL,
  findDesktopProtocolUrl,
  getDesktopAppOrigin,
  getDesktopBrowserStartUrl,
  getDesktopAccountLinkingBrowserUrl,
  getDesktopHomeUrl,
  getDesktopLocalMailUrl,
  getDesktopMailAccountId,
  getDesktopPostAuthUrl,
  getDesktopSessionRestoreUrl,
  getDesktopWindowChrome,
  getDesktopWindowDragCss,
  isAllowedDesktopNavigation,
  isAllowedExternalUrl,
  isDesktopAuthProvider,
  isDesktopLocalMailUrl,
  normalizeDesktopCallbackPath,
  parseDesktopAuthCallback,
  resolveDesktopStartUrl,
  shouldSmokeLocalMail,
  shouldUseLocalMailRenderer,
} from "./desktop";
import { installDesktopWindowFocus } from "./window-focus";
import { createMailNotifier } from "./mail-notifications";
import {
  createMenuBarHandoff,
  isMenuBarSessionCookie,
} from "./menu-bar-handoff";
import { captureDesktopError, initDesktopSentry } from "./sentry";
import { startEventLoopDelayMonitor } from "./health";
import { readDesktopAttachment } from "./mail-engine/attachment";
import { registerMailEnginePushIpc } from "./mail-engine/push-ipc";
import {
  createDesktopMailProcessOwner,
  type DesktopMailProcessOwner,
} from "./mail-engine/utility-host";
import {
  closeAndWipeDesktopMailbox,
  closeDesktopMailbox,
} from "./mail-engine/wipe";
import {
  DEFAULT_DESKTOP_WINDOW_HEIGHT,
  DEFAULT_DESKTOP_WINDOW_WIDTH,
  type DesktopWindowBounds,
  fitWindowBoundsToWorkArea,
  MAX_DESKTOP_WINDOWS,
  MIN_DESKTOP_WINDOW_HEIGHT,
  MIN_DESKTOP_WINDOW_WIDTH,
  parseDesktopWindowStates,
} from "./windows";

const PARTITION = "persist:inbox-zero";
const DESKTOP_AUTH_PROOF_TTL_MS = 5 * 60 * 1000;
const PENDING_CALLBACK_PATH_FILE = "pending-auth-callback-path";
const LAST_APP_URL_FILE = "last-app-url";
const WINDOWS_STATE_FILE = "windows.json";
// Every account tab plus All stays loaded, so a switch only swaps views.
// Beyond this, the least recently shown inbox is closed.
const MAX_INBOX_TABS_PER_WINDOW = 8;
const INBOX_SWITCH_TIMEOUT_MS = 4000;
const INBOX_WARM_TIMEOUT_MS = 20_000;
const MAX_WARM_INBOX_PATHS = 100;

type AppTab = {
  view: WebContentsView;
  contents: WebContents;
  // Stands in for the page's URL until its first navigation commits.
  startUrl: string;
  role: TabRole;
  page: TabPage;
  // Last URL worth restoring on the next launch; unset on the login page.
  restoreUrl?: string;
};
// What a tab is doing in its window. A window shows exactly one tab, waits on
// at most one and warms at most one; setTabRole keeps that true.
type TabRole =
  // `fromAccountId` is the account inbox on screen before this one.
  | { kind: "shown"; fromAccountId?: string }
  // The user clicked this inbox and sees it once it is ready.
  | { kind: "awaited"; url: string; requestedAt: number; timeout: Timeout }
  // Loading in the background, holding up the next background load.
  | { kind: "warming"; timeout: Timeout }
  | { kind: "hidden" };
// How far the tab's page has got, reset by every full navigation.
type TabPage =
  // Before the first navigation commits, which keeps a pending reset.
  | { kind: "starting"; combinedReset?: CombinedReset }
  | {
      kind: "loading";
      appliesInboxView: boolean;
      combinedReset?: CombinedReset;
    }
  | { kind: "ready"; appliesInboxView: boolean };
// A loading All inbox shows the split it was picked with once it is ready,
// even if a slow load came on screen first.
type CombinedReset = { split: string | null };
type Timeout = ReturnType<typeof setTimeout>;
type AppWindow = {
  window: BaseWindow;
  // Most recently shown first.
  tabs: AppTab[];
  // Inboxes the user can switch to, loaded in the background one at a time.
  warmUrls: string[];
  // Inboxes of the accounts the page last listed, to tell when one leaves.
  listedInboxKeys: Set<string | null>;
};

const HIDDEN: TabRole = { kind: "hidden" };

const appWindows: AppWindow[] = [];
const unreadByContents = new Map<number, number>();
const loadRecoveryByContents = new Map<
  number,
  ReturnType<typeof installDesktopLoadRecovery>
>();
let lastResumedAt: number | null = null;
let lastFocused: AppWindow | null = null;
let persistWindowsTimer: ReturnType<typeof setTimeout> | undefined;
let pendingAuthProof: { verifier: string; expiresAt: number } | null = null;
const handledAuthStates = new Set<string>();
let pendingAuthUrl: string | null = null;
let pendingCallbackPath: string | null = null;
let isQuitting = false;
const appOrigin = getDesktopAppOrigin();
const homeUrl = getDesktopHomeUrl(appOrigin);
const localMailRendererFile = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "renderer/index.html",
);
const localMailUrl = shouldUseLocalMailRenderer()
  ? getDesktopLocalMailUrl(localMailRendererFile)
  : null;
const mailNotifier = createMailNotifier({
  origin: appOrigin,
  isFocused: () => appWindows.some(({ window }) => window.isFocused()),
  isSupported: () => Notification.isSupported(),
  createNotification: (options) => new Notification(options),
  openWindow: openAppWindow,
  copyText: (text) => clipboard.writeText(text),
});
type DesktopUpdateStatus =
  | ({ state: "downloading" } & DesktopDownloadProgress)
  | { state: "ready"; version: string }
  | null;

let downloadPercent: number | null = null;
let updateStatus: DesktopUpdateStatus = null;
const updateStatusSubscribers = new Map<WebContents, () => void>();
let mailEngineOpening = false;
const mailEngineOpeningSubscribers = new Set<WebContents>();
let refreshDesktopMenu: (() => void) | undefined;

// Every inbox view stays loaded, and one renderer process per view costs about
// 80 MB each. Pages of the app share a renderer instead. The account-switch
// bench watches the visible inbox's main thread while the hidden ones load
// and idle, and sharing showed no long tasks there.
app.commandLine.appendSwitch("process-per-site");

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  startDesktopApp();
}

function startDesktopApp() {
  initDesktopSentry();
  nativeTheme.themeSource = "light";
  app.setAppUserModelId("com.getinboxzero.desktop");
  if (shouldSmokeLocalMail()) app.disableHardwareAcceleration();

  ipcMain.on("desktop:ready", (event) => {
    if (!isTrustedDesktopEvent(event)) return;
    loadRecoveryByContents.get(event.sender.id)?.markReady();
  });
  ipcMain.on("desktop:unread-count", (event, count: unknown) => {
    if (!isTrustedDesktopEvent(event)) return;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)
      return;
    unreadByContents.set(event.sender.id, count);
    applyUnreadBadge();
  });
  ipcMain.handle("desktop:open-window", (event, path: unknown) => {
    if (!isTrustedDesktopEvent(event)) return;
    const callbackPath = normalizeDesktopCallbackPath(path);
    if (!callbackPath) return;
    const url = new URL(callbackPath, appOrigin).toString();
    if (!isAllowedDesktopNavigation(url, appOrigin, localMailRendererFile))
      return;
    // The account switcher's modifier-click opens a separate visible window
    // when this account is only cached in the current one.
    openAppWindow(url, { navigate: true, reuseCachedInbox: false });
  });
  ipcMain.handle("desktop:switch-inbox", (event, path: unknown) => {
    if (!isTrustedDesktopEvent(event)) return false;
    const source = findTab((tab) => tab.contents === event.sender);
    const callbackPath = normalizeDesktopCallbackPath(path);
    if (source?.tab.role.kind !== "shown" || !callbackPath) return false;
    const url = new URL(callbackPath, appOrigin).toString();
    if (
      !getDesktopMailAccountId(url, appOrigin) ||
      !getDesktopMailAccountId(source.tab.contents.getURL(), appOrigin)
    ) {
      return false;
    }
    return switchInbox(source.appWindow, url, Date.now());
  });
  const refreshAccountOrder = createAccountOrderRefresh(
    (signal) =>
      session
        .fromPartition(PARTITION)
        .fetch(new URL("/api/user/email-accounts", appOrigin).toString(), {
          signal,
          credentials: "include",
          cache: "no-store",
          redirect: "error",
        }),
    (confirmation) => {
      for (const { tabs } of appWindows) {
        for (const { contents } of tabs) {
          if (contents.isDestroyed()) continue;
          const accountId = getDesktopMailAccountId(
            contents.getURL(),
            appOrigin,
          );
          if (accountId) {
            const { ids } = confirmation;
            // Never send account IDs into a window outside the current set.
            contents.send(
              "desktop:account-order",
              ids?.includes(accountId)
                ? confirmation
                : { ids: null, retryLocally: true },
            );
          }
        }
      }
    },
    (readId) => {
      for (const { tabs } of appWindows) {
        for (const { contents } of tabs) {
          if (
            !contents.isDestroyed() &&
            getDesktopMailAccountId(contents.getURL(), appOrigin)
          )
            contents.send("desktop:account-order-read", readId);
        }
      }
    },
  );
  const orderSaves = observeAccountOrderSaves(refreshAccountOrder);
  ipcMain.handle("desktop:observe-account-save", (event) => {
    if (!isTrustedDesktopEvent(event)) return false;
    if (!getDesktopMailAccountId(event.sender.getURL(), appOrigin))
      return false;
    return orderSaves.expectSave(event.sender.id);
  });
  ipcMain.on("desktop:warm-inboxes", (event, paths: unknown) => {
    if (!isTrustedDesktopEvent(event) || !Array.isArray(paths)) return;
    const source = findTab((tab) => tab.contents === event.sender);
    if (source?.tab.role.kind !== "shown") return;
    const urls = paths.flatMap((path) => {
      const callbackPath = normalizeDesktopCallbackPath(path);
      if (!callbackPath) return [];
      const url = new URL(callbackPath, appOrigin).toString();
      return inboxKey(url) ? [url] : [];
    });
    // The whole list, so an account beyond the view cap is not taken for one
    // that was removed. Loading still stops at the cap.
    warmInboxes(source.appWindow, urls.slice(0, MAX_WARM_INBOX_PATHS));
  });
  ipcMain.on("desktop:applies-inbox-view", (event) => {
    if (!isTrustedDesktopEvent(event)) return;
    const match = findTab((tab) => tab.contents === event.sender);
    if (match && match.tab.page.kind !== "starting")
      match.tab.page.appliesInboxView = true;
  });
  ipcMain.on("desktop:inbox-ready", (event, accountId: unknown) => {
    if (!isTrustedDesktopEvent(event)) return;
    const match = findTab((tab) => tab.contents === event.sender);
    if (!match) return;
    const { appWindow, tab } = match;
    const url = tab.contents.getURL();
    if (
      typeof accountId !== "string" ||
      getDesktopMailAccountId(url, appOrigin) !== accountId
    ) {
      return;
    }
    const { page, role } = tab;
    if (page.kind === "ready") return;
    tab.page = {
      kind: "ready",
      appliesInboxView: page.kind === "loading" && page.appliesInboxView,
    };
    if (page.combinedReset)
      tab.contents.send(
        "desktop:reset-combined-inbox",
        page.combinedReset.split,
      );
    if (role.kind === "awaited") {
      activateInbox(appWindow, tab, {
        requestedAt: role.requestedAt,
        warm: false,
      });
    } else if (role.kind === "warming") {
      finishWarming(appWindow, tab);
    } else if (role.kind === "shown" && !tabWithRole(appWindow, "awaited")) {
      // A page shown before it loaded missed the account it was shown from.
      // While its own switch waits, that switch's end resends it instead.
      resendInboxShown(appWindow);
    }
  });
  ipcMain.handle("mail-engine", (event, payload: unknown) => {
    if (!isTrustedDesktopEvent(event)) return { status: "invalid" };
    return getDesktopMailOwner().handleIpc(payload);
  });
  ipcMain.handle("desktop:read-attachment", (event, payload: unknown) => {
    if (!isTrustedDesktopEvent(event))
      throw new Error("Untrusted attachment request");
    return readDesktopAttachment({
      payload,
      origin: appOrigin,
      client: desktopMailClient(),
      fetch: (url, init) => event.sender.session.fetch(url, init),
    });
  });
  registerMailEnginePushIpc({
    ipcMain,
    isTrusted: isTrustedDesktopEvent,
    getOwner: getDesktopMailOwner,
  });
  ipcMain.handle("mail-engine-wipe", async (event) => {
    if (!isTrustedDesktopEvent(event)) return { status: "invalid" };
    for (const appWindow of appWindows) closeInactiveInboxes(appWindow);
    await wipeDesktopMailOwner();
    return { status: "ok" };
  });
  ipcMain.handle("desktop:update-status", (event) => {
    if (!isTrustedDesktopEvent(event)) return null;
    subscribeToUpdateStatus(event.sender);
    return updateStatus;
  });
  ipcMain.on("desktop:update-status-unsubscribe", (event) => {
    if (!isTrustedDesktopEvent(event)) return;
    updateStatusSubscribers.get(event.sender)?.();
  });
  ipcMain.handle("desktop:mail-engine-opening", (event) => {
    if (!isTrustedDesktopEvent(event)) return false;
    const contents = event.sender;
    if (!mailEngineOpeningSubscribers.has(contents)) {
      mailEngineOpeningSubscribers.add(contents);
      contents.once("destroyed", () =>
        mailEngineOpeningSubscribers.delete(contents),
      );
    }
    return mailEngineOpening;
  });
  ipcMain.handle("desktop:install-update", (event) => {
    if (!isTrustedDesktopEvent(event)) return;
    installUpdate();
  });
  const mainEventLoopDelay = startEventLoopDelayMonitor();
  let lastHealthReadAt = Date.now();
  ipcMain.handle("desktop:health", async (event) => {
    if (!isTrustedDesktopEvent(event)) return null;
    const now = Date.now();
    const intervalMs = now - lastHealthReadAt;
    lastHealthReadAt = now;
    return {
      version: app.getVersion(),
      intervalMs,
      mainEventLoopDelayMs: mainEventLoopDelay.drain(),
      engine: (await desktopMailOwner?.health()) ?? null,
      mailboxBytes: readMailboxBytes(),
    };
  });

  app.on("second-instance", (_event, argv) => {
    const protocolUrl = findDesktopProtocolUrl(argv);
    if (protocolUrl) {
      handleAuthCallbackUrl(protocolUrl).catch(reportSignInError);
    }
    focusAppWindow();
  });

  if (process.defaultApp) {
    if (process.argv.length >= 2) {
      app.setAsDefaultProtocolClient(DESKTOP_PROTOCOL, process.execPath, [
        path.resolve(process.argv[1]),
      ]);
    }
  } else {
    app.setAsDefaultProtocolClient(DESKTOP_PROTOCOL);
  }

  app.on("open-url", (event, url) => {
    event.preventDefault();
    if (app.isReady()) {
      handleAuthCallbackUrl(url).catch(reportSignInError);
      return;
    }
    pendingAuthUrl = url;
  });

  ipcMain.handle(
    "desktop-auth:start",
    async (event, provider: unknown, options: unknown) => {
      if (!isTrustedDesktopEvent(event) || !isDesktopAuthProvider(provider)) {
        throw new Error("Unsupported sign-in provider");
      }
      const callbackPath = getStartAuthCallbackPath(options);
      persistPendingCallbackPath(callbackPath);
      try {
        const verifier = randomBytes(32).toString("base64url");
        pendingAuthProof = {
          verifier,
          expiresAt: Date.now() + DESKTOP_AUTH_PROOF_TTL_MS,
        };
        const challenge = createHash("sha256")
          .update(verifier)
          .digest("base64url");
        await openExternal(
          getDesktopBrowserStartUrl(appOrigin, provider, challenge),
        );
      } catch (error) {
        pendingAuthProof = null;
        persistPendingCallbackPath(null);
        throw error;
      }
    },
  );

  app.on("before-quit", () => {
    isQuitting = true;
    // Skip if windows already closed; last-window `close` already wrote the snapshot.
    if (appWindows.length > 0) persistWindowsNow();
    closeDesktopMailOwner().catch(() => undefined);
  });

  app.whenReady().then(async () => {
    let syncMenuBarHelper: ReturnType<typeof createMenuBarHandoff> | undefined;
    let desktopUpdateReady = false;
    const applyDesktopMenu = () => {
      configureDesktopApplicationMenu({
        updateReady: desktopUpdateReady,
        downloadPercent,
        checkForUpdates: () => {
          if (desktopUpdateReady) {
            installUpdate();
            return;
          }
          checkForDesktopUpdatesManually(prepareToQuitForUpdate, {
            showsProgressInApp: hasVisibleUpdateStatusSubscriber,
          }).catch(logDesktopUpdateError);
        },
        createWindow: () => createAppWindow(),
        getActiveContents: (window) => {
          const appWindow = appWindows.find(
            (candidate) => candidate.window === window,
          );
          return appWindow && shownTab(appWindow).contents;
        },
        openSettings: () => {
          shownTab(focusAppWindow()).contents.send("desktop:open-settings");
        },
        recordDiagnostics: () => {
          recordDesktopDiagnostics({
            getMailOwner: () => desktopMailOwner,
            databasePath: desktopMailboxPath(),
          });
        },
      });
    };
    refreshDesktopMenu = applyDesktopMenu;
    applyDesktopMenu();
    if (!shouldSmokeLocalMail()) {
      // Overlap TLS/socket setup with window creation and page load.
      session
        .fromPartition(PARTITION)
        .preconnect({ url: appOrigin, numSockets: 2 });
    }
    const { webRequest } = session.fromPartition(PARTITION);
    const appRequests = { urls: [`${appOrigin}/*`] };
    webRequest.onSendHeaders(appRequests, (details) => {
      if (
        details.method === "POST" &&
        getDesktopMailAccountId(details.url, appOrigin)
      )
        orderSaves.sent(details);
    });
    webRequest.onCompleted(appRequests, orderSaves.finished);
    webRequest.onErrorOccurred(appRequests, (details) => {
      orderSaves.finished(details);
      if (details.webContentsId === undefined) return;
      loadRecoveryByContents
        .get(details.webContentsId)
        ?.recordRequestError(details);
    });
    // A page fetched just before sleep, or while the network was coming back,
    // is the usual cause of a window that never boots.
    powerMonitor.on("resume", () => {
      lastResumedAt = Date.now();
      for (const recovery of loadRecoveryByContents.values()) {
        recovery.retryIfNotBooted();
      }
    });
    if (
      process.platform === "darwin" &&
      app.isPackaged &&
      !shouldSmokeLocalMail()
    ) {
      const desktopSession = session.fromPartition(PARTITION);
      const originHost = new URL(appOrigin).hostname;
      const sync = createMenuBarHandoff({
        origin: appOrigin,
        contentsPath: path.dirname(process.resourcesPath),
        session: desktopSession,
        openPath: (bundle) => shell.openPath(bundle),
        onFailure: reportMenuBarFailure,
        onIneligibleSession: offerMenuBarSignIn,
      });
      syncMenuBarHelper = sync;
      desktopSession.cookies.on("changed", (_event, cookie, cause) => {
        if (!isMenuBarSessionCookie(cookie) || cause === "overwrite") return;
        const domain = cookie.domain?.replace(/^\./u, "");
        if (
          domain &&
          domain !== originHost &&
          !originHost.endsWith(`.${domain}`)
        )
          return;
        sync();
      });
    }
    restoreAppWindows();
    const startupAuthUrl =
      pendingAuthUrl ?? findDesktopProtocolUrl(process.argv);
    pendingAuthUrl = null;
    if (startupAuthUrl) {
      await handleAuthCallbackUrl(startupAuthUrl);
    }
    syncMenuBarHelper?.();
    if (!shouldSmokeLocalMail()) {
      startDesktopAutoUpdate(undefined, {
        onUpdateReady: (version) => {
          desktopUpdateReady = true;
          setUpdateStatus({ state: "ready", version });
          setDownloadProgress(null);
        },
        onDownloadProgress: setDownloadProgress,
        prepareToQuit: prepareToQuitForUpdate,
      }).catch(logDesktopUpdateError);
    }
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });

  app.on("activate", () => {
    focusAppWindow();
  });
}

function installUpdate() {
  installDownloadedDesktopUpdate(prepareToQuitForUpdate).catch(
    logDesktopUpdateError,
  );
}

function prepareToQuitForUpdate() {
  // On macOS the updater closes every window before `before-quit`, which then
  // has no windows left to snapshot for the relaunch.
  if (appWindows.length > 0) persistWindowsNow();
  isQuitting = true;
}

function setDownloadProgress(progress: DesktopDownloadProgress | null) {
  downloadPercent = progress?.percent ?? null;
  if (progress) setUpdateStatus({ state: "downloading", ...progress });
  else if (updateStatus?.state === "downloading") setUpdateStatus(null);
  refreshDesktopMenu?.();
  syncUpdateProgressBar();
}

function setUpdateStatus(status: DesktopUpdateStatus) {
  updateStatus = status;
  for (const contents of updateStatusSubscribers.keys()) {
    contents.send("desktop:update-status", status);
  }
}

// A full navigation can land on a page that never subscribes, so it drops the
// subscription; the new page subscribes again if it shows update status.
function subscribeToUpdateStatus(contents: WebContents) {
  if (updateStatusSubscribers.has(contents)) return;
  const unsubscribe = () => {
    updateStatusSubscribers.delete(contents);
    contents.off("did-navigate", unsubscribe);
    contents.off("destroyed", unsubscribe);
  };
  updateStatusSubscribers.set(contents, unsubscribe);
  contents.on("did-navigate", unsubscribe);
  contents.on("destroyed", unsubscribe);
}

// On macOS the last window hides instead of closing, so a toast there would
// go unseen.
function hasVisibleUpdateStatusSubscriber() {
  return [...updateStatusSubscribers.keys()].some((contents) => {
    const match = findTab((tab) => tab.contents === contents);
    return (
      match?.tab.role.kind === "shown" && match.appWindow.window.isVisible()
    );
  });
}

function syncUpdateProgressBar() {
  const onView = appWindows.some(
    ({ window }) => window.isFocused() && window.isVisible(),
  );
  const progress =
    downloadPercent === null || !onView
      ? -1
      : Math.min(1, Math.max(0, downloadPercent / 100));
  for (const { window } of appWindows) {
    if (!window.isDestroyed()) window.setProgressBar(progress);
  }
}

function restoreAppWindows() {
  for (const state of readStoredWindowStates()) createAppWindow(state);
  if (appWindows.length === 0) createAppWindow();
}

function createAppWindow(options?: {
  url?: string;
  bounds?: DesktopWindowBounds;
  isMaximized?: boolean;
}): AppWindow {
  const existing = appWindows[0];
  if (appWindows.length === 1 && existing && !existing.window.isVisible()) {
    if (options?.url)
      shownTab(existing)
        .contents.loadURL(options.url)
        .catch(() => {});
    showWindow(existing);
    return existing;
  }

  const startUrl = resolveDesktopStartUrl({
    requestedUrl: options?.url,
    localMailUrl,
    homeUrl,
    rendererFile: localMailRendererFile,
  });
  const bounds = resolveWindowBounds(options?.bounds);
  const window = new BaseWindow({
    width: bounds?.width ?? DEFAULT_DESKTOP_WINDOW_WIDTH,
    height: bounds?.height ?? DEFAULT_DESKTOP_WINDOW_HEIGHT,
    ...(bounds ? { x: bounds.x, y: bounds.y } : {}),
    minWidth: MIN_DESKTOP_WINDOW_WIDTH,
    minHeight: MIN_DESKTOP_WINDOW_HEIGHT,
    title: "Inbox Zero",
    ...getDesktopWindowChrome(),
  });
  const tab = createAppTab(startUrl, { kind: "shown" });
  const appWindow: AppWindow = {
    window,
    tabs: [tab],
    warmUrls: [],
    listedInboxKeys: new Set(),
  };
  appWindows.push(appWindow);
  lastFocused = appWindow;
  window.contentView.addChildView(tab.view);
  layoutTabs(appWindow);
  applyUnreadBadge();

  window.on("resize", () => layoutTabs(appWindow));
  installDesktopWindowFocus(
    window,
    () => shownTab(appWindow).contents,
    () => {
      lastFocused = appWindow;
      applyUnreadBadge();
      syncUpdateProgressBar();
    },
  );
  if (options?.isMaximized) window.maximize();
  window.on("blur", () => {
    syncUpdateProgressBar();
  });
  window.on("moved", schedulePersistWindows);
  window.on("resized", schedulePersistWindows);
  window.on("maximize", schedulePersistWindows);
  window.on("unmaximize", schedulePersistWindows);
  // Keep the last window alive on macOS so reopening from the dock is instant
  // instead of a cold page load. Extra windows close for real.
  window.on("close", (event) => {
    if (
      process.platform === "darwin" &&
      !isQuitting &&
      appWindows.length <= 1
    ) {
      event.preventDefault();
      window.hide();
    } else if (!isQuitting && appWindows.length === 1) {
      // Persist before the last window is removed so quit/close cannot write [].
      persistWindowsNow();
    }
  });
  window.on("closed", () => {
    const index = appWindows.indexOf(appWindow);
    if (index !== -1) appWindows.splice(index, 1);
    appWindow.warmUrls = [];
    for (const tab of appWindow.tabs) {
      clearRoleTimeout(tab.role);
      destroyAppTab(tab);
    }
    if (lastFocused === appWindow) lastFocused = appWindows.at(-1) ?? null;
    applyUnreadBadge();
    if (!isQuitting && appWindows.length > 0) persistWindowsNow();
  });

  tab.contents.loadURL(startUrl).catch(() => {});
  return appWindow;
}

function createAppTab(startUrl: string, role: TabRole = HIDDEN): AppTab {
  const view = new WebContentsView({
    webPreferences: {
      preload: path.join(import.meta.dirname, "preload.cjs"),
      partition: PARTITION,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  view.setBackgroundColor(getDesktopWindowChrome().backgroundColor);
  const contents = view.webContents;
  const tab: AppTab = {
    view,
    contents,
    startUrl,
    role,
    page: { kind: "starting" },
  };
  rememberTabUrl(tab, startUrl);

  applyNavigationPolicy(contents);
  applyDesktopWindowDragRegion(contents);
  installDesktopContextMenu(contents, {
    getWindow: () =>
      findTab((candidate) => candidate === tab)?.appWindow.window,
    openExternal: (url) => {
      openExternal(url).catch(() => {});
    },
  });
  contents.on("did-navigate", (_event, url) => {
    tab.page = {
      kind: "loading",
      appliesInboxView: false,
      // A split picked during the first load is not for a later page.
      combinedReset:
        tab.page.kind === "starting" ? tab.page.combinedReset : undefined,
    };
    const match = findTab((candidate) => candidate === tab);
    if (match && tab.role.kind === "shown")
      dropInboxesAfterNavigation(match.appWindow, url);
    else if (match && tab.role.kind !== "awaited" && !inboxKey(url))
      // A background inbox that redirected away, e.g. to sign in, or that
      // failed to an error page, has nothing to switch to.
      setImmediate(() => dropBackgroundInbox(match.appWindow, tab));
    rememberTabUrl(tab, url);
  });
  contents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
    if (!isMainFrame) return;
    // On screen, a view change is the user's, newer than a split picked
    // while the inbox was loading.
    if (tab.role.kind === "shown" && tab.page.kind !== "ready")
      tab.page = { ...tab.page, combinedReset: undefined };
    rememberTabUrl(tab, url);
  });
  // Inboxes share one renderer, so a crash takes all of them down. The open
  // inbox, and one the user waits on, reload where they were; background ones
  // close and warm again one at a time, so they do not slow the open one.
  contents.on("render-process-gone", () => {
    // A split picked for a page that crashed before it was ready still
    // applies to the page that replaces it.
    tab.page = {
      kind: "starting",
      combinedReset:
        tab.page.kind === "ready" ? undefined : tab.page.combinedReset,
    };
    const match = findTab((candidate) => candidate === tab);
    if (match && (tab.role.kind === "hidden" || tab.role.kind === "warming")) {
      removeInactiveInbox(match.appWindow, tab);
    }
  });
  loadRecoveryByContents.set(
    contents.id,
    installDesktopLoadRecovery(contents, {
      appOrigin,
      getStartUrl: () => tab.restoreUrl ?? startUrl,
      onBootFailure: reportBootFailure,
    }),
  );
  if (shouldSmokeLocalMail()) installLocalMailSmoke(contents);
  return tab;
}

// Unlike a BrowserWindow, a BaseWindow does not destroy its views' pages when
// it closes.
function destroyAppTab(tab: AppTab) {
  unreadByContents.delete(tab.contents.id);
  loadRecoveryByContents.get(tab.contents.id)?.dispose();
  loadRecoveryByContents.delete(tab.contents.id);
  if (!tab.contents.isDestroyed()) tab.contents.close();
}

function switchInbox(
  appWindow: AppWindow,
  url: string,
  requestedAt: number,
): boolean | "current" | "reused" {
  const awaited = tabWithRole(appWindow, "awaited");
  if (awaited?.role.url === url) return true;
  // A newer click supersedes the pending one. Its inbox keeps loading in the
  // background, ready for the next switch to it.
  if (awaited) setTabRole(appWindow, awaited, HIDDEN);
  const activeUrl = shownTab(appWindow).contents.getURL();
  if (activeUrl === url) {
    if (awaited) resendInboxShown(appWindow);
    warmNextInbox(appWindow);
    return "current";
  }

  const target = new URL(url);
  const targetKey = inboxKey(url);
  const targetIsCombined = targetKey === COMBINED_INBOX_KEY;
  // A tab click with an explicit search or filter still opens that view.
  target.searchParams.delete("accountScope");
  target.searchParams.sort();
  // The combined view can apply the requested split while it clears search.
  const hasReusableCombinedSplit =
    targetIsCombined &&
    target.searchParams.size === 1 &&
    target.searchParams.has("split");
  const canRestoreView =
    !target.hash && (!target.search || hasReusableCombinedSplit);
  // A plain tab click on the open inbox, e.g. to take back a click on another
  // tab that is still loading, keeps it as it is.
  if (inboxKey(activeUrl) === targetKey) {
    if (awaited) resendInboxShown(appWindow);
    // Background loads held for a superseded click carry on.
    warmNextInbox(appWindow);
    return canRestoreView && !targetIsCombined ? "current" : false;
  }
  // Any loaded All inbox serves the combined view, whichever account's route
  // it was first opened from.
  const sameInbox = appWindow.tabs.find(
    (tab) => !tab.contents.isDestroyed() && inboxKey(tabUrl(tab)) === targetKey,
  );
  const usable = sameInbox && !sameInbox.contents.isCrashed();
  const matchesTargetView = (tabUrl: string) => {
    const current = new URL(tabUrl);
    current.searchParams.delete("accountScope");
    if (!target.searchParams.has("thread-id")) {
      current.searchParams.delete("thread-id");
      current.searchParams.delete("thread-account-id");
    }
    current.searchParams.sort();
    return current.search === target.search && current.hash === target.hash;
  };
  // Splits belong to an account, so an All inbox opened from another account
  // cannot show the requested one.
  const splitFromOtherAccount =
    sameInbox &&
    targetIsCombined &&
    target.searchParams.has("split") &&
    getDesktopMailAccountId(tabUrl(sameInbox), appOrigin) !==
      getDesktopMailAccountId(url, appOrigin);
  const showsTargetView =
    sameInbox &&
    !splitFromOtherAccount &&
    (canRestoreView || matchesTargetView(tabUrl(sameInbox)));
  const appliesTargetView =
    sameInbox?.page.kind === "ready" &&
    sameInbox.page.appliesInboxView &&
    !targetIsCombined &&
    !target.hash;
  if (
    usable &&
    sameInbox.page.kind === "ready" &&
    (showsTargetView || appliesTargetView)
  ) {
    if (targetIsCombined) {
      sameInbox.contents.send(
        "desktop:reset-combined-inbox",
        target.searchParams.get("split"),
      );
    } else if (!showsTargetView) {
      sameInbox.contents.send("desktop:apply-inbox-view", target.search);
    }
    activateInbox(appWindow, sameInbox, { requestedAt, warm: true });
    return "reused";
  }
  // An inbox still loading in the background shows as soon as it is ready.
  if (usable && showsTargetView) {
    if (targetIsCombined && sameInbox.page.kind !== "ready") {
      sameInbox.page = {
        ...sameInbox.page,
        combinedReset: { split: target.searchParams.get("split") },
      };
    }
    awaitPendingInbox(appWindow, sameInbox, url, requestedAt);
    return true;
  }
  if (sameInbox) removeInactiveInbox(appWindow, sameInbox);
  // Superseded clicks keep their inboxes loading, so the cap holds here too,
  // closing the least recently shown inboxes first.
  for (const older of appWindow.tabs.slice(MAX_INBOX_TABS_PER_WINDOW - 1)) {
    if (older.role.kind !== "shown") removeInactiveInbox(appWindow, older);
  }

  const tab = createAppTab(url);
  appWindow.tabs.push(tab);
  layoutTabs(appWindow);
  awaitPendingInbox(appWindow, tab, url, requestedAt);
  loadInbox(appWindow, tab, url);
  return true;
}

function loadInbox(appWindow: AppWindow, tab: AppTab, url: string) {
  tab.contents.loadURL(url).then(
    () => {
      const { role } = tab;
      // A page that redirected away from the inbox never reports ready.
      if (role.kind === "awaited" && tab.contents.getURL() !== url) {
        activateInbox(appWindow, tab, {
          requestedAt: role.requestedAt,
          warm: false,
        });
      }
    },
    () => {
      if (tab.contents.isDestroyed()) return;
      const { role } = tab;
      dropBackgroundInbox(appWindow, tab);
      // The open inbox takes over a click whose own page failed to load.
      if (role.kind === "awaited")
        shownTab(appWindow)
          .contents.loadURL(role.url)
          .catch(() => {});
    },
  );
}

function awaitPendingInbox(
  appWindow: AppWindow,
  tab: AppTab,
  url: string,
  requestedAt: number,
) {
  // Old web deployments and accounts that are still syncing may not report
  // readiness. Show their normal loading or error state after a bounded wait.
  const timeout = setTimeout(
    () => activateInbox(appWindow, tab, { requestedAt, warm: false }),
    INBOX_SWITCH_TIMEOUT_MS,
  );
  setTabRole(appWindow, tab, { kind: "awaited", url, requestedAt, timeout });
}

function activateInbox(
  appWindow: AppWindow,
  tab: AppTab,
  shown: { requestedAt?: number; warm?: boolean } = {},
) {
  const { window } = appWindow;
  const activeTab = shownTab(appWindow);
  if (window.isDestroyed() || tab.contents.isDestroyed()) return;
  // Bringing any inbox on screen settles a click still waiting on another.
  const awaited = tabWithRole(appWindow, "awaited");
  if (awaited && awaited !== tab) setTabRole(appWindow, awaited, HIDDEN);
  // A reused All inbox keeps the route it was first opened from, so it learns
  // which account the user came from to write new mail from it.
  const previousKey = inboxKey(tabUrl(activeTab));
  const fromAccountId =
    previousKey && previousKey !== COMBINED_INBOX_KEY ? previousKey : undefined;
  setTabRole(appWindow, tab, { kind: "shown", fromAccountId });
  appWindow.tabs = [tab, ...appWindow.tabs.filter((entry) => entry !== tab)];
  window.contentView.addChildView(tab.view);
  window.contentView.removeChildView(activeTab.view);
  if (window.isFocused()) tab.contents.focus();
  // An inbox that came on screen on another page, e.g. sign-in after its
  // session ended, takes the window off the inboxes like a navigation would.
  if (!inboxKey(tabUrl(tab))) closeInactiveInboxes(appWindow);
  // Also settles a switch this page started, however it came on screen.
  tab.contents.send("desktop:inbox-shown", { ...shown, fromAccountId });
  for (const older of appWindow.tabs.slice(MAX_INBOX_TABS_PER_WINDOW)) {
    removeInactiveInbox(appWindow, older);
  }
  applyUnreadBadge();
  syncUpdateProgressBar();
  schedulePersistWindows();
  warmNextInbox(appWindow);
}

function warmInboxes(appWindow: AppWindow, urls: string[]) {
  const wanted = new Set(urls.map(inboxKey));
  // A removed account no longer has a tab to switch to, and a loaded All
  // inbox still shows its mail.
  const accountRemoved = appWindow.tabs.some((tab) => {
    const key = inboxKey(tabUrl(tab));
    return key !== null && !wanted.has(key);
  });
  const accountUnlisted = [...appWindow.listedInboxKeys].some(
    (key) => !wanted.has(key),
  );
  appWindow.listedInboxKeys = wanted;
  appWindow.warmUrls = urls;
  for (const tab of appWindow.tabs) {
    const key = inboxKey(tabUrl(tab));
    if (
      (tab.role.kind === "hidden" || tab.role.kind === "warming") &&
      (!wanted.has(key) ||
        ((accountRemoved || accountUnlisted) && key === COMBINED_INBOX_KEY))
    ) {
      removeInactiveInbox(appWindow, tab);
    }
  }
  warmNextInbox(appWindow);
}

// One at a time, and never while the user waits on a switch, so loading in
// the background does not compete with the inbox they asked for.
function warmNextInbox(appWindow: AppWindow) {
  if (
    tabWithRole(appWindow, "warming") ||
    tabWithRole(appWindow, "awaited") ||
    appWindow.window.isDestroyed() ||
    appWindow.tabs.length >= MAX_INBOX_TABS_PER_WINDOW
  ) {
    return;
  }
  const loadedKeys = new Set(
    appWindow.tabs
      .filter((tab) => !tab.contents.isDestroyed())
      .map((tab) => inboxKey(tabUrl(tab))),
  );
  const url = appWindow.warmUrls.find((url) => !loadedKeys.has(inboxKey(url)));
  if (!url) return;
  const tab = createAppTab(url);
  appWindow.tabs.push(tab);
  layoutTabs(appWindow);
  setTabRole(appWindow, tab, {
    kind: "warming",
    // A slow inbox stays loaded but no longer holds up the others.
    timeout: setTimeout(
      () => finishWarming(appWindow, tab),
      INBOX_WARM_TIMEOUT_MS,
    ),
  });
  loadInbox(appWindow, tab, url);
}

// Closes an inbox that failed to load. It is not loaded in the background
// again until the page asks for its inboxes anew.
function dropBackgroundInbox(appWindow: AppWindow, tab: AppTab) {
  if (tab.role.kind === "shown" || !appWindow.tabs.includes(tab)) return;
  const failedKey = inboxKey(tab.startUrl);
  appWindow.warmUrls = appWindow.warmUrls.filter(
    (url) => inboxKey(url) !== failedKey,
  );
  removeInactiveInbox(appWindow, tab);
  warmNextInbox(appWindow);
}

function finishWarming(appWindow: AppWindow, tab: AppTab) {
  if (tab.role.kind !== "warming") return;
  setTabRole(appWindow, tab, HIDDEN);
  warmNextInbox(appWindow);
}

// In-app moves are client-side, so a full page load away from the inboxes,
// such as sign-out, may end the session the loaded inboxes belong to. A load
// of an inbox, e.g. a reload, keeps them, minus a duplicate of that inbox.
function dropInboxesAfterNavigation(appWindow: AppWindow, url: string) {
  const key = inboxKey(url);
  if (!key) {
    closeInactiveInboxes(appWindow);
    return;
  }
  for (const tab of appWindow.tabs) {
    if (
      tab.role.kind !== "shown" &&
      !tab.contents.isDestroyed() &&
      inboxKey(tabUrl(tab)) === key
    ) {
      removeInactiveInbox(appWindow, tab);
    }
  }
}

const COMBINED_INBOX_KEY = "all";

/** Which inbox a URL shows: an account's, the combined one, or none. */
function inboxKey(url: string) {
  const accountId = getDesktopMailAccountId(url, appOrigin);
  if (!accountId) return null;
  return URL.parse(url)?.searchParams.get("accountScope") === "all"
    ? COMBINED_INBOX_KEY
    : accountId;
}

function tabUrl(tab: AppTab) {
  return tab.contents.getURL() || tab.startUrl;
}

function closeInactiveInboxes(appWindow: AppWindow) {
  appWindow.warmUrls = [];
  for (const tab of appWindow.tabs) {
    if (tab.role.kind !== "shown") removeInactiveInbox(appWindow, tab);
  }
}

function removeInactiveInbox(appWindow: AppWindow, tab: AppTab) {
  const wasAwaited = tab.role.kind === "awaited";
  setTabRole(appWindow, tab, HIDDEN);
  if (wasAwaited) resendInboxShown(appWindow);
  appWindow.tabs = appWindow.tabs.filter((entry) => entry !== tab);
  destroyAppTab(tab);
}

// The one place a tab's role changes. A role other than hidden moves to the
// tab from the tab that held it, and a role's timer ends with the role.
function setTabRole(appWindow: AppWindow, tab: AppTab, role: TabRole) {
  if (role.kind !== "hidden") {
    for (const other of appWindow.tabs) {
      if (other !== tab && other.role.kind === role.kind) {
        clearRoleTimeout(other.role);
        other.role = HIDDEN;
      }
    }
  }
  clearRoleTimeout(tab.role);
  tab.role = role;
}

function clearRoleTimeout(role: TabRole) {
  if (role.kind === "awaited" || role.kind === "warming")
    clearTimeout(role.timeout);
}

function tabWithRole<Kind extends TabRole["kind"]>(
  appWindow: AppWindow,
  kind: Kind,
) {
  return appWindow.tabs.find(
    (tab): tab is AppTab & { role: Extract<TabRole, { kind: Kind }> } =>
      tab.role.kind === kind,
  );
}

function shownTab(appWindow: AppWindow) {
  const tab = tabWithRole(appWindow, "shown");
  if (!tab) throw new Error("Desktop window has no shown tab");
  return tab;
}

// Tells the open inbox it is still the one shown, ending the mark of a
// switch it started and repeating the account it was shown from.
function resendInboxShown(appWindow: AppWindow) {
  const shown = tabWithRole(appWindow, "shown");
  if (!shown || shown.contents.isDestroyed()) return;
  shown.contents.send("desktop:inbox-shown", {
    fromAccountId: shown.role.fromAccountId,
  });
}

function layoutTabs({ window, tabs }: AppWindow) {
  const [width, height] = window.getContentSize();
  for (const tab of tabs) tab.view.setBounds({ x: 0, y: 0, width, height });
}

function reportBootFailure(failure: DesktopBootFailure) {
  captureDesktopError(
    new Error("Desktop web app did not boot"),
    { area: "load-recovery", reason: failure.reason },
    {
      extra: {
        ...failure,
        online: net.isOnline(),
        msSinceResume:
          lastResumedAt === null ? null : Date.now() - lastResumedAt,
      },
    },
  );
}

function resolveWindowBounds(
  stored?: DesktopWindowBounds,
): DesktopWindowBounds | undefined {
  if (stored) {
    return fitWindowBoundsToWorkArea(
      stored,
      screen.getDisplayMatching(stored).workArea,
    );
  }
  const source =
    lastFocused && !lastFocused.window.isDestroyed()
      ? lastFocused.window
      : null;
  if (!source) return;
  const bounds = source.getNormalBounds();
  return fitWindowBoundsToWorkArea(
    { ...bounds, x: bounds.x + 28, y: bounds.y + 28 },
    screen.getDisplayMatching(source.getBounds()).workArea,
  );
}

function rememberTabUrl(tab: AppTab, url: string) {
  if (url.startsWith("data:") || url === "about:blank") return;
  if (URL.parse(url)?.pathname === "/login") {
    tab.restoreUrl = undefined;
    clearMailIndicators();
    schedulePersistWindows();
    return;
  }
  if (getDesktopSessionRestoreUrl(appOrigin, url)) {
    tab.restoreUrl = url;
    schedulePersistWindows();
  }
}

function readStoredWindowStates() {
  try {
    return parseDesktopWindowStates(
      JSON.parse(fs.readFileSync(userDataFile(WINDOWS_STATE_FILE), "utf8")),
      appOrigin,
    );
  } catch {
    return parseDesktopWindowStates([{ url: readLastAppUrl() }], appOrigin);
  }
}

function schedulePersistWindows() {
  clearTimeout(persistWindowsTimer);
  persistWindowsTimer = setTimeout(persistWindowsNow, 200);
}

function persistWindowsNow() {
  clearTimeout(persistWindowsTimer);
  persistWindowsTimer = undefined;
  const states = appWindows
    .flatMap((appWindow) => {
      const { window } = appWindow;
      if (window.isDestroyed()) return [];
      const url = shownTab(appWindow).restoreUrl;
      if (!url) return [];
      return [
        {
          url,
          bounds: window.getNormalBounds(),
          isMaximized: window.isMaximized(),
        },
      ];
    })
    .slice(0, MAX_DESKTOP_WINDOWS);
  try {
    fs.writeFileSync(
      userDataFile(WINDOWS_STATE_FILE),
      JSON.stringify(states),
      "utf8",
    );
    fs.rmSync(userDataFile(LAST_APP_URL_FILE), { force: true });
  } catch {
    // Restoring windows is best-effort; never break navigation over it.
  }
}

function isTrustedDesktopEvent(event: IpcMainEvent | IpcMainInvokeEvent) {
  if (
    !findTab((tab) => tab.contents === event.sender) ||
    event.senderFrame !== event.sender.mainFrame
  ) {
    return false;
  }
  if (event.senderFrame.origin === appOrigin) return true;
  return isDesktopLocalMailUrl(event.sender.getURL(), localMailRendererFile);
}

function applyUnreadBadge() {
  const count =
    lastFocused && !lastFocused.window.isDestroyed()
      ? (unreadByContents.get(shownTab(lastFocused).contents.id) ?? 0)
      : 0;
  setUnreadBadge(count);
}

function setUnreadBadge(count: number) {
  if (process.platform === "darwin")
    app.dock?.setBadge(count ? String(count) : "");
  else if (process.platform === "linux") app.setBadgeCount(count);
}

function clearMailIndicators() {
  unreadByContents.clear();
  applyUnreadBadge();
  mailNotifier.close();
}

function readLastAppUrl(): string | null {
  try {
    return fs.readFileSync(userDataFile(LAST_APP_URL_FILE), "utf8");
  } catch {
    return null;
  }
}

function userDataFile(name: string) {
  return path.join(app.getPath("userData"), name);
}

function applyDesktopWindowDragRegion(contents: WebContents) {
  const dragCss = getDesktopWindowDragCss();
  if (!dragCss) return;
  contents.on("dom-ready", () => {
    contents.insertCSS(dragCss).catch(() => {});
  });
}

function applyNavigationPolicy(contents: WebContents) {
  contents.setWindowOpenHandler(({ url }) => {
    if (isAllowedDesktopNavigation(url, appOrigin, localMailRendererFile)) {
      openAppWindow(url, { navigate: true });
    } else {
      openExternal(url).catch(showSignInError);
    }
    return { action: "deny" };
  });

  contents.on("will-navigate", guardNavigation);
  contents.on("will-redirect", guardNavigation);
}

function guardNavigation(event: { preventDefault: () => void }, url: string) {
  if (isAllowedDesktopNavigation(url, appOrigin, localMailRendererFile)) return;
  event.preventDefault();
  openExternal(url).catch(showSignInError);
}

function openAppWindow(
  url: string,
  options?: { navigate?: boolean; reuseCachedInbox?: boolean },
) {
  const accountId = getDesktopMailAccountId(url, appOrigin);
  if (!accountId) return createAppWindow({ url });

  const targetIsCombined =
    new URL(url).searchParams.get("accountScope") === "all";
  const matchesScope = (tabUrl: string) =>
    (URL.parse(tabUrl)?.searchParams.get("accountScope") === "all") ===
    targetIsCombined;
  const existing =
    findTab(
      (tab) =>
        tab.role.kind === "shown" &&
        tabAccountId(tab) === accountId &&
        matchesScope(tab.restoreUrl ?? tab.contents.getURL()),
    ) ??
    findTab(
      (tab) =>
        options?.reuseCachedInbox !== false &&
        tab.role.kind !== "shown" &&
        tab.page.kind === "ready" &&
        !tab.contents.isDestroyed() &&
        !tab.contents.isCrashed() &&
        getDesktopMailAccountId(tab.contents.getURL(), appOrigin) ===
          accountId &&
        matchesScope(tab.contents.getURL()),
    ) ??
    findTab(
      (tab) => tab.role.kind === "shown" && tabAccountId(tab) === accountId,
    );
  if (!existing) return createAppWindow({ url });

  const { appWindow, tab } = existing;
  const awaited = tabWithRole(appWindow, "awaited");
  if (awaited) removeInactiveInbox(appWindow, awaited);
  if (tab.role.kind !== "shown") activateInbox(appWindow, tab);
  if (options?.navigate) {
    const current = tab.restoreUrl ?? tab.contents.getURL();
    if (current !== url) tab.contents.loadURL(url).catch(() => {});
  }
  showWindow(appWindow);
  return appWindow;
}

function findTab(predicate: (tab: AppTab) => boolean) {
  for (const appWindow of appWindows) {
    const tab = appWindow.tabs.find(predicate);
    if (tab) return { appWindow, tab };
  }
}

function tabAccountId(tab: AppTab) {
  return getDesktopMailAccountId(
    tab.restoreUrl ?? tab.contents.getURL(),
    appOrigin,
  );
}

function focusAppWindow(): AppWindow {
  const appWindow =
    (lastFocused && !lastFocused.window.isDestroyed()
      ? lastFocused
      : appWindows[0]) ?? createAppWindow();
  showWindow(appWindow);
  return appWindow;
}

function showWindow({ window }: AppWindow) {
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

async function handleAuthCallbackUrl(url: string) {
  const contents = shownTab(focusAppWindow()).contents;
  const callback = parseDesktopAuthCallback(url);
  if (!callback.ok) {
    // The callback text comes from the URL, so keep it out of telemetry.
    captureDesktopError(new Error("Authentication callback failed"), {
      area: "sign-in",
    });
    showSignInError(new Error(callback.error));
    return;
  }
  // The server can issue more than one code per sign-in when the browser
  // repeats the callback request.
  if (handledAuthStates.has(callback.state)) return;
  handledAuthStates.add(callback.state);

  try {
    const proof = pendingAuthProof;
    if (!proof || proof.expiresAt <= Date.now()) {
      throw new Error("Start signing in again from the desktop app");
    }
    await exchangeAuthCode(
      contents.session,
      callback.code,
      callback.state,
      proof.verifier,
    );
    if (pendingAuthProof === proof) pendingAuthProof = null;
    await contents.loadURL(consumePostAuthUrl()).catch(() => {});
  } catch (error) {
    handledAuthStates.delete(callback.state);
    reportSignInError(error);
  }
}

async function exchangeAuthCode(
  session: Session,
  code: string,
  state: string,
  codeVerifier: string,
) {
  const response = await session.fetch(
    new URL("/api/mobile-auth/exchange-code", appOrigin).toString(),
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({ code, state, codeVerifier }),
    },
  );

  if (!response.ok) {
    throw new Error("Could not finish signing in");
  }
}

function consumePostAuthUrl() {
  return getDesktopPostAuthUrl(appOrigin, consumePendingCallbackPath());
}

function persistPendingCallbackPath(callbackPath: string | null) {
  pendingCallbackPath = callbackPath;
  const file = getPendingCallbackPathFile();
  if (!callbackPath) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.writeFileSync(file, callbackPath, "utf8");
}

function consumePendingCallbackPath(): string | null {
  const fromMemory = pendingCallbackPath;
  pendingCallbackPath = null;

  let fromDisk: string | null = null;
  try {
    fromDisk = fs.readFileSync(getPendingCallbackPathFile(), "utf8");
  } catch {
    fromDisk = null;
  }
  fs.rmSync(getPendingCallbackPathFile(), { force: true });

  return normalizeDesktopCallbackPath(fromMemory ?? fromDisk);
}

function getPendingCallbackPathFile() {
  return userDataFile(PENDING_CALLBACK_PATH_FILE);
}

function getStartAuthCallbackPath(options: unknown): string | null {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    return null;
  }
  if (!("callbackPath" in options)) return null;
  return normalizeDesktopCallbackPath(options.callbackPath);
}

async function openExternal(url: string) {
  if (!isAllowedExternalUrl(url)) return;
  await shell.openExternal(
    getDesktopAccountLinkingBrowserUrl(url, appOrigin) ?? url,
  );
}

function reportSignInError(error: unknown) {
  captureDesktopError(error, { area: "sign-in" });
  showSignInError(error);
}

function showSignInError(error: unknown) {
  dialog.showErrorBox(
    "Sign in failed",
    error instanceof Error ? error.message : "Could not finish signing in",
  );
}

function offerMenuBarSignIn(bundle: string) {
  dialog
    .showMessageBox({
      type: "info",
      message: "Connect Inbox Zero Menu Bar",
      detail:
        "Open the helper and sign in with Google or Microsoft to receive verification codes.",
      buttons: ["Open Menu Bar Helper", "Later"],
      cancelId: 1,
    })
    .then(async ({ response }) => {
      if (response === 0 && (await shell.openPath(bundle))) {
        reportMenuBarFailure("opening helper");
      }
    })
    .catch(() => reportMenuBarFailure("offering helper sign-in"));
}

function reportMenuBarFailure(stage: string) {
  const error = new Error(`Menu bar handoff failed while ${stage}`);
  process.stderr.write(`${error.message}\n`);
  captureDesktopError(error, { area: "sign-in" });
}

let desktopMailOwner: DesktopMailProcessOwner | undefined;

function getDesktopMailOwner() {
  desktopMailOwner ??= createDesktopMailProcess();
  return desktopMailOwner;
}

function desktopMailClient() {
  return `desktop/${app.getVersion()}`;
}

function desktopMailboxPath() {
  return path.join(app.getPath("userData"), "mailbox.sqlite");
}

function createDesktopMailProcess() {
  const ses = session.fromPartition(PARTITION);
  return createDesktopMailProcessOwner({
    databasePath: desktopMailboxPath(),
    origin: appOrigin,
    client: desktopMailClient(),
    fork: () =>
      utilityProcess.fork(
        path.join(import.meta.dirname, "mail-engine-child.js"),
        [],
        { serviceName: "Inbox Zero Mail Engine" },
      ),
    cookieHeader: async (url) => {
      const cookies = await ses.cookies.get({ url });
      return cookies
        .map((cookie) => `${cookie.name}=${cookie.value}`)
        .join("; ");
    },
    onNewMail: mailNotifier.notify,
    onOpeningChange: (opening) => {
      mailEngineOpening = opening;
      for (const contents of mailEngineOpeningSubscribers) {
        contents.send("desktop:mail-engine-opening", opening);
      }
    },
    onEngineError: (error) =>
      captureDesktopError(error, { area: "mail-engine" }),
  });
}

async function closeDesktopMailOwner() {
  const owner = desktopMailOwner;
  desktopMailOwner = undefined;
  await closeDesktopMailbox(owner);
}

async function wipeDesktopMailOwner() {
  const owner = desktopMailOwner;
  desktopMailOwner = undefined;
  await closeAndWipeDesktopMailbox({
    owner,
    databasePath: desktopMailboxPath(),
  });
}

function readMailboxBytes() {
  const databasePath = desktopMailboxPath();
  let bytes = 0;
  for (const file of [databasePath, `${databasePath}-wal`]) {
    try {
      bytes += fs.statSync(file).size;
    } catch {
      // The WAL file only exists while the database is open.
    }
  }
  return bytes;
}

function installLocalMailSmoke(contents: WebContents) {
  const deadline = setTimeout(() => {
    writeLocalMailSmoke({
      url: contents.isDestroyed() ? "" : contents.getURL(),
      ready: false,
    });
    finishLocalMailSmoke(1);
  }, 20_000);

  const onFinish = () => {
    if (contents.isDestroyed()) return;
    const url = contents.getURL();
    if (!url.startsWith("file:")) return;
    contents.off("did-finish-load", onFinish);
    waitForLocalMailReady(contents)
      .then(async (ready) => {
        const engine = ready && (await isLocalMailEngineReady());
        clearTimeout(deadline);
        writeLocalMailSmoke({ url, ready, engine });
        finishLocalMailSmoke(ready && engine ? 0 : 1);
      })
      .catch(() => {
        clearTimeout(deadline);
        writeLocalMailSmoke({ url, ready: false });
        finishLocalMailSmoke(1);
      });
  };
  contents.on("did-finish-load", onFinish);
}

async function waitForLocalMailReady(contents: WebContents) {
  for (let attempt = 0; attempt < 40; attempt++) {
    if (contents.isDestroyed()) return false;
    const text = String(
      await contents
        .executeJavaScript('document.body ? document.body.innerText : ""')
        .catch(() => ""),
    );
    if (text.includes("Inbox Zero")) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

async function isLocalMailEngineReady() {
  const result = await getDesktopMailOwner()
    .handleIpc({
      protocolVersion: 1,
      requestId: "local-mail-smoke",
      method: "inspect",
      payload: {},
    })
    .catch(() => null);
  return result?.status === "ok";
}

function writeLocalMailSmoke(payload: {
  url: string;
  ready: boolean;
  engine?: boolean;
}) {
  process.stdout.write(
    `ELECTRON_PACKAGED_LOCAL_MAIL ${JSON.stringify(payload)}\n`,
  );
}

function finishLocalMailSmoke(code: number) {
  isQuitting = true;
  app.exit(code);
  setTimeout(() => {
    process.exit(code);
  }, 250);
}
