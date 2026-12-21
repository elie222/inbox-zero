import { app, dialog, Notification, powerMonitor } from "electron";
import type { AppUpdater, UpdateInfo } from "electron-updater";
import { captureDesktopError } from "./sentry";
import { isTransientNetworkError } from "./network-errors";
import { getDesktopUpdateFeedUrl } from "./update-feed";

export const DESKTOP_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;
// A mail client is often left open for days, so waiting for a quit means a
// downloaded update may never apply. Fifteen minutes without keyboard or mouse
// input (or a locked screen) means nobody is mid-task, and it is short enough
// to fire before most machines' default sleep timers. Polling each minute
// keeps the restart close to that point without measurable cost.
export const DESKTOP_IDLE_INSTALL_THRESHOLD_SECONDS = 15 * 60;
export const DESKTOP_IDLE_INSTALL_CHECK_MS = 60 * 1000;

type UpdateState =
  | { status: "idle" }
  | {
      status: "checking_manual";
      bufferedPercent: number | null;
      promise: Promise<boolean>;
    }
  | {
      status: "downloading";
      version: string;
      percent: number;
      downloadId: number;
      dialogPromise: Promise<boolean> | null;
    }
  | {
      status: "ready";
      version: string;
      idleInstallTimer: ReturnType<typeof setInterval> | undefined;
      prompting: boolean;
      installing: boolean;
    };

let updateState: UpdateState = { status: "idle" };
let nextDownloadId = 0;
let updateEventsBound = false;
let updateCheckTimer: ReturnType<typeof setInterval> | undefined;
let onUpdateReady: ((version: string) => void) | undefined;
let prepareToQuitWhenIdle: (() => void) | undefined;
let onDownloadProgress:
  | ((progress: DesktopDownloadProgress | null) => void)
  | undefined;

export type DesktopDownloadProgress = { version: string; percent: number };

export function logDesktopUpdateError(error: unknown) {
  console.error(
    error instanceof Error ? error.message : "Desktop update check failed",
  );
  if (!isTransientNetworkError(error)) {
    captureDesktopError(error, { area: "auto-update" });
  }
}

export function resetDesktopAutoUpdateForTests() {
  if (updateState.status === "ready") {
    clearInterval(updateState.idleInstallTimer);
  }
  transitionUpdateState({ status: "idle" });
  nextDownloadId = 0;
  updateEventsBound = false;
  clearInterval(updateCheckTimer);
  updateCheckTimer = undefined;
  onUpdateReady = undefined;
  onDownloadProgress = undefined;
  prepareToQuitWhenIdle = undefined;
}

export function isDesktopUpdateReady() {
  return updateState.status === "ready";
}

export async function startDesktopAutoUpdate(
  isPackaged = app.isPackaged,
  handlers?: {
    onUpdateReady?: (version: string) => void;
    onDownloadProgress?: (progress: DesktopDownloadProgress | null) => void;
    /** Enables installing a downloaded update once the computer is idle. */
    prepareToQuit?: () => void;
  },
): Promise<boolean> {
  if (!isPackaged) return false;
  prepareToQuitWhenIdle = handlers?.prepareToQuit;

  try {
    const autoUpdater = await getDesktopAutoUpdater(handlers);
    scheduleDesktopUpdateChecks(autoUpdater);
    observeDownload(await autoUpdater.checkForUpdates());
    return true;
  } catch (error) {
    logDesktopUpdateError(error);
    return false;
  }
}

export async function installDownloadedDesktopUpdate(
  prepareToQuit: () => void,
): Promise<boolean> {
  if (updateState.status !== "ready" || updateState.installing) return false;
  transitionUpdateState({ ...updateState, installing: true });

  try {
    const autoUpdater = await getDesktopAutoUpdater();
    prepareToQuit();
    autoUpdater.quitAndInstall(true, true);
    return true;
  } finally {
    if (updateState.status === "ready") {
      transitionUpdateState({ ...updateState, installing: false });
    }
  }
}

export function checkForDesktopUpdatesManually(
  prepareToQuit: () => void,
  {
    isPackaged = app.isPackaged,
    showsProgressInApp = () => false,
  }: { isPackaged?: boolean; showsProgressInApp?: () => boolean } = {},
): Promise<boolean> {
  if (!isPackaged) {
    return dialog
      .showMessageBox({
        type: "info",
        message: "Updates are unavailable in development builds",
        detail: "Install a released version of Inbox Zero to receive updates.",
      })
      .then(() => false);
  }

  if (updateState.status === "checking_manual") {
    return updateState.promise;
  }

  if (updateState.status === "downloading") {
    if (showsProgressInApp()) return Promise.resolve(true);
    return showDownloadingDialog(updateState.version);
  }

  if (updateState.status === "ready") {
    return promptReadyUpdate(prepareToQuit);
  }

  const promise = runManualUpdateCheck(prepareToQuit, showsProgressInApp);
  if (updateState.status === "idle") {
    transitionUpdateState({
      status: "checking_manual",
      bufferedPercent: null,
      promise,
    });
  }
  return promise;
}

function getUpdateState(): UpdateState {
  return updateState;
}

function transitionUpdateState(next: UpdateState) {
  updateState = next;
}

async function runManualUpdateCheck(
  prepareToQuit: () => void,
  showsProgressInApp: () => boolean,
): Promise<boolean> {
  try {
    const autoUpdater = await getDesktopAutoUpdater();
    if (getUpdateState().status === "ready") {
      return promptReadyUpdate(prepareToQuit, autoUpdater);
    }

    const result = await autoUpdater.checkForUpdates();
    if (!result) throw new Error("Desktop updater is unavailable");

    if (getUpdateState().status === "ready") {
      observeDownload(result);
      return promptReadyUpdate(prepareToQuit, autoUpdater);
    }

    if (!result.isUpdateAvailable) {
      try {
        await dialog.showMessageBox({
          type: "info",
          message: "You're up to date",
          detail: `Inbox Zero ${app.getVersion()} is the latest version.`,
        });
      } finally {
        if (getUpdateState().status === "checking_manual") {
          transitionUpdateState({ status: "idle" });
        }
      }
      return true;
    }

    const downloadId = ++nextDownloadId;
    const current = getUpdateState();
    const percent =
      current.status === "checking_manual" ? (current.bufferedPercent ?? 0) : 0;
    const version = result.updateInfo.version;
    transitionUpdateState({
      status: "downloading",
      version,
      percent,
      downloadId,
      dialogPromise: null,
    });
    observeDownload(result, () => handleDownloadFailure(downloadId));
    onDownloadProgress?.({ version, percent });

    if (showsProgressInApp()) return true;
    return await showDownloadingDialog(version);
  } catch (error) {
    logDesktopUpdateError(error);
    try {
      await dialog.showMessageBox({
        type: "error",
        message: "Couldn't check for updates",
        detail: "Please try again later.",
      });
    } finally {
      if (getUpdateState().status === "checking_manual") {
        transitionUpdateState({ status: "idle" });
      }
    }
    return false;
  }
}

function showDownloadingDialog(version: string): Promise<boolean> {
  if (updateState.status === "downloading" && updateState.dialogPromise) {
    return updateState.dialogPromise;
  }
  const dialogPromise = dialog
    .showMessageBox({
      type: "info",
      message: `Downloading Inbox Zero ${version}`,
      detail:
        "You can keep using Inbox Zero. Restart to Update will appear in the app menu when it's ready.",
    })
    .then(() => true)
    .finally(() => {
      if (
        updateState.status === "downloading" &&
        updateState.dialogPromise === dialogPromise
      ) {
        transitionUpdateState({ ...updateState, dialogPromise: null });
      }
    });
  if (updateState.status === "downloading") {
    transitionUpdateState({ ...updateState, dialogPromise });
  }
  return dialogPromise;
}

async function promptReadyUpdate(
  prepareToQuit: () => void,
  resolvedUpdater?: AppUpdater,
): Promise<boolean> {
  if (
    updateState.status !== "ready" ||
    updateState.prompting ||
    updateState.installing
  ) {
    return true;
  }

  transitionUpdateState({ ...updateState, prompting: true });
  try {
    const autoUpdater = resolvedUpdater ?? (await getDesktopAutoUpdater());
    if (updateState.status !== "ready") return true;
    const { response } = await dialog.showMessageBox({
      type: "info",
      buttons: ["Restart to Update", "Later"],
      defaultId: 0,
      cancelId: 1,
      message: "An update is ready to install",
      detail: `Inbox Zero ${updateState.version} has been downloaded. Restart now to finish updating.`,
    });
    if (
      response === 0 &&
      updateState.status === "ready" &&
      !updateState.installing
    ) {
      transitionUpdateState({
        ...updateState,
        prompting: false,
        installing: true,
      });
      try {
        prepareToQuit();
        autoUpdater.quitAndInstall(true, true);
      } finally {
        if (updateState.status === "ready") {
          transitionUpdateState({ ...updateState, installing: false });
        }
      }
    }
    return true;
  } finally {
    if (updateState.status === "ready" && updateState.prompting) {
      transitionUpdateState({ ...updateState, prompting: false });
    }
  }
}

async function getDesktopAutoUpdater(handlers?: {
  onUpdateReady?: (version: string) => void;
  onDownloadProgress?: (progress: DesktopDownloadProgress | null) => void;
}): Promise<AppUpdater> {
  if (handlers?.onUpdateReady) onUpdateReady = handlers.onUpdateReady;
  if (handlers?.onDownloadProgress) {
    onDownloadProgress = handlers.onDownloadProgress;
  }

  const { autoUpdater } = await import("electron-updater");
  autoUpdater.setFeedURL({
    provider: "generic",
    url: getDesktopUpdateFeedUrl(),
  });
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  bindUpdateDownloaded(autoUpdater);
  return autoUpdater;
}

function bindUpdateDownloaded(autoUpdater: AppUpdater) {
  if (updateEventsBound) return;
  updateEventsBound = true;
  autoUpdater.on("download-progress", (progress: { percent: number }) => {
    reportProgress(Math.round(progress.percent));
  });
  autoUpdater.on("update-downloaded", (info: UpdateInfo) => {
    if (updateState.status === "ready" && updateState.version === info.version)
      return;
    const wasDownloading = updateState.status === "downloading";
    const existingTimer =
      updateState.status === "ready" ? updateState.idleInstallTimer : undefined;
    const prompting =
      updateState.status === "ready" ? updateState.prompting : false;
    const installing =
      updateState.status === "ready" ? updateState.installing : false;

    transitionUpdateState({
      status: "ready",
      version: info.version,
      idleInstallTimer: existingTimer ?? startIdleInstallTimer(),
      prompting,
      installing,
    });
    notifyUpdateReady(info.version);
    onUpdateReady?.(info.version);
    if (wasDownloading) {
      onDownloadProgress?.(null);
    }
  });
}

function startIdleInstallTimer(): ReturnType<typeof setInterval> | undefined {
  const prepareToQuit = prepareToQuitWhenIdle;
  if (!prepareToQuit) return;
  const timer = setInterval(() => {
    const state = powerMonitor.getSystemIdleState(
      DESKTOP_IDLE_INSTALL_THRESHOLD_SECONDS,
    );
    if (state !== "idle" && state !== "locked") return;
    // Keep polling: a successful install exits the app, while electron-updater
    // reports most install failures on its `error` event and returns normally,
    // so the next idle check is the retry.
    installDownloadedDesktopUpdate(prepareToQuit).catch(logDesktopUpdateError);
  }, DESKTOP_IDLE_INSTALL_CHECK_MS);
  timer.unref();
  return timer;
}

// Events that arrive before the check resolves have no version yet; the check
// reports the latest percent once it knows which version is downloading.
function reportProgress(percent: number) {
  if (updateState.status === "checking_manual") {
    transitionUpdateState({ ...updateState, bufferedPercent: percent });
    return;
  }
  if (updateState.status !== "downloading") return;
  if (percent === updateState.percent) return;
  transitionUpdateState({ ...updateState, percent });
  onDownloadProgress?.({ version: updateState.version, percent });
}

function handleDownloadFailure(downloadId: number) {
  if (
    updateState.status !== "downloading" ||
    updateState.downloadId !== downloadId
  ) {
    return;
  }
  transitionUpdateState({ status: "idle" });
  onDownloadProgress?.(null);
}

function notifyUpdateReady(version: string) {
  try {
    if (!Notification.isSupported()) return;
    new Notification({
      title: "Update ready to install",
      body: `Restart Inbox Zero to finish updating to ${version}.`,
    }).show();
  } catch (error) {
    logDesktopUpdateError(error);
  }
}

function scheduleDesktopUpdateChecks(autoUpdater: AppUpdater) {
  if (updateCheckTimer) return;
  updateCheckTimer = setInterval(() => {
    autoUpdater
      .checkForUpdates()
      .then((result) => observeDownload(result))
      .catch(logDesktopUpdateError);
  }, DESKTOP_UPDATE_INTERVAL_MS);
  updateCheckTimer.unref();
}

function observeDownload(
  result: { downloadPromise?: Promise<unknown> | null } | null | undefined,
  onFailure?: () => void,
) {
  result?.downloadPromise?.catch((error: unknown) => {
    onFailure?.();
    logDesktopUpdateError(error);
  });
}
