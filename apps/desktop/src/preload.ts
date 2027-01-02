import { contextBridge, ipcRenderer } from "electron";

// The menu can fire before the page subscribes (e.g. a window still loading),
// so hold the request until a listener arrives.
let openSettingsListener: (() => void) | null = null;
let openSettingsPending = false;
ipcRenderer.on("desktop:open-settings", () => {
  if (openSettingsListener) openSettingsListener();
  else openSettingsPending = true;
});

// The page controls the DOM, so a click on a marked element alone must
// not allow a refresh. Admit one save during a real drag's release.
type Gesture =
  | {
      kind: "pressed";
      id: number;
      x: number;
      y: number;
      row: Element;
      index: number;
    }
  | { kind: "dragging"; id: number; row: Element; index: number }
  | { kind: "released" };
let gesture: Gesture | undefined;

window.addEventListener(
  "pointerdown",
  (event) => {
    if (!event.isTrusted) return;
    if (
      gesture &&
      gesture.kind !== "released" &&
      gesture.id !== event.pointerId
    )
      return;
    gesture = undefined;
    if (event.button !== 0 || !(event.target instanceof Element)) return;
    const row = event.target.closest("[data-account-id]");
    if (!row?.parentElement) return;
    gesture = {
      kind: "pressed",
      row,
      index: Array.from(row.parentElement.children).indexOf(row),
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
    };
  },
  true,
);
window.addEventListener(
  "pointermove",
  (event) => {
    if (
      !event.isTrusted ||
      gesture?.kind !== "pressed" ||
      event.pointerId !== gesture.id
    )
      return;
    if (Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) >= 4)
      gesture = {
        kind: "dragging",
        id: event.pointerId,
        row: gesture.row,
        index: gesture.index,
      };
  },
  true,
);
window.addEventListener(
  "pointercancel",
  (event) => {
    if (
      event.isTrusted &&
      gesture &&
      gesture.kind !== "released" &&
      gesture.id === event.pointerId
    )
      gesture = undefined;
  },
  true,
);
window.addEventListener(
  "keydown",
  (event) => {
    if (event.isTrusted && event.key === "Escape") gesture = undefined;
  },
  true,
);
window.addEventListener(
  "pointerup",
  (event) => {
    if (
      !event.isTrusted ||
      !gesture ||
      gesture.kind === "released" ||
      gesture.id !== event.pointerId
    )
      return;
    if (
      gesture.kind !== "dragging" ||
      !gesture.row.parentElement ||
      gesture.row.parentElement.children[gesture.index] === gesture.row
    ) {
      gesture = undefined;
      return;
    }
    const released = { kind: "released" } as const;
    gesture = released;
    setTimeout(() => {
      if (gesture === released) gesture = undefined;
    }, 0);
  },
  true,
);

contextBridge.exposeInMainWorld("inboxZeroDesktop", {
  setUnreadCount: (count: number) =>
    ipcRenderer.send("desktop:unread-count", count),
  signalReady: () => ipcRenderer.send("desktop:ready"),
  openWindow: (path: string) => ipcRenderer.invoke("desktop:open-window", path),
  switchInbox: (path: string) =>
    ipcRenderer.invoke("desktop:switch-inbox", path),
  signalInboxReady: (accountId: string) =>
    ipcRenderer.send("desktop:inbox-ready", accountId),
  beginAccountReorder: () => {
    if (gesture?.kind !== "released") return null;
    gesture = undefined;
    return ipcRenderer.invoke("desktop:observe-account-save");
  },
  onAccountOrderRead: (listener: (readId: number) => void) => {
    const handler = (_event: unknown, readId: number) => listener(readId);
    ipcRenderer.on("desktop:account-order-read", handler);
    return () => {
      ipcRenderer.removeListener("desktop:account-order-read", handler);
    };
  },
  onAccountOrder: (listener: (confirmation: unknown) => void) => {
    const handler = (_event: unknown, confirmation: unknown) =>
      listener(confirmation);
    ipcRenderer.on("desktop:account-order", handler);
    return () => {
      ipcRenderer.removeListener("desktop:account-order", handler);
    };
  },
  warmInboxes: (paths: string[]) =>
    ipcRenderer.send("desktop:warm-inboxes", paths),
  onApplyInboxView: (listener: (search: string) => void) => {
    const handler = (_event: unknown, search: string) => listener(search);
    ipcRenderer.on("desktop:apply-inbox-view", handler);
    ipcRenderer.send("desktop:applies-inbox-view");
    return () => {
      ipcRenderer.removeListener("desktop:apply-inbox-view", handler);
    };
  },
  onInboxShown: (listener: (shown: InboxShown) => void) => {
    const handler = (_event: unknown, shown: InboxShown) => listener(shown);
    ipcRenderer.on("desktop:inbox-shown", handler);
    return () => {
      ipcRenderer.removeListener("desktop:inbox-shown", handler);
    };
  },
  onResetCombinedInbox: (listener: (splitId: string | null) => void) => {
    const handler = (_event: unknown, splitId: string | null) =>
      listener(splitId);
    ipcRenderer.on("desktop:reset-combined-inbox", handler);
    return () => {
      ipcRenderer.removeListener("desktop:reset-combined-inbox", handler);
    };
  },
  startAuth: (provider: string, options?: { callbackPath?: string }) =>
    ipcRenderer.invoke("desktop-auth:start", provider, options),
  readAttachment: (payload: unknown) =>
    ipcRenderer.invoke("desktop:read-attachment", payload),
  supportsNoMatchingMessage: true,
  mailEngine: (payload: unknown) => ipcRenderer.invoke("mail-engine", payload),
  mailEngineSubscribe: (input: unknown) =>
    ipcRenderer.invoke("mail-engine-subscribe", input),
  mailEngineUnsubscribe: (subscriptionId: string) =>
    ipcRenderer.invoke("mail-engine-unsubscribe", subscriptionId),
  onMailEngineSnapshot: (listener: (event: unknown) => void) => {
    const handler = (_event: unknown, message: unknown) => listener(message);
    ipcRenderer.on("mail-engine-snapshot", handler);
    return () => {
      ipcRenderer.removeListener("mail-engine-snapshot", handler);
    };
  },
  onOpenSettings: (listener: () => void) => {
    openSettingsListener = listener;
    if (openSettingsPending) {
      openSettingsPending = false;
      listener();
    }
    return () => {
      if (openSettingsListener === listener) openSettingsListener = null;
    };
  },
  onUpdateStatus: (listener: (status: unknown) => void) => {
    let subscribed = true;
    const handler = (_event: unknown, status: unknown) => listener(status);
    ipcRenderer.on("desktop:update-status", handler);
    ipcRenderer.invoke("desktop:update-status").then((status) => {
      if (subscribed) listener(status);
    });
    return () => {
      subscribed = false;
      ipcRenderer.removeListener("desktop:update-status", handler);
      ipcRenderer.send("desktop:update-status-unsubscribe");
    };
  },
  onMailEngineOpening: (listener: (opening: boolean) => void) => {
    let subscribed = true;
    const handler = (_event: unknown, opening: boolean) => listener(opening);
    ipcRenderer.on("desktop:mail-engine-opening", handler);
    ipcRenderer.invoke("desktop:mail-engine-opening").then((opening) => {
      if (subscribed) listener(opening);
    });
    return () => {
      subscribed = false;
      ipcRenderer.removeListener("desktop:mail-engine-opening", handler);
    };
  },
  installUpdate: () => ipcRenderer.invoke("desktop:install-update"),
  wipeMailbox: () => ipcRenderer.invoke("mail-engine-wipe"),
  getDesktopHealth: () => ipcRenderer.invoke("desktop:health"),
});

type InboxShown = {
  requestedAt?: number;
  warm?: boolean;
  fromAccountId?: string;
};
