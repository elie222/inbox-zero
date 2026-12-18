"use client";

import { useCallback, useEffect, useRef } from "react";
import { isTypingTarget } from "@/lib/shortcuts/registry";

/** Marks the mail sidebar, in the rail and in the narrow-screen panel. */
const FOLDERS_SIDEBAR_ATTRIBUTE = "data-mail-sidebar";
const FOLDERS_SIDEBAR = `[${FOLDERS_SIDEBAR_ATTRIBUTE}]`;
const FOLDER_ITEMS = "nav a[href], nav button:not(:disabled)";
const WIDE_SCREEN = "(min-width: 1024px)";
const RAIL_NAME = "left-sidebar";
// Widgets whose own arrow keys must keep working.
const ARROW_KEY_WIDGETS =
  '[role="dialog"], [role="menu"], [role="listbox"], [role="tablist"], [role="slider"], [role="radiogroup"], [data-email-editor-root]';
// The rail expands and the panel mounts over a few frames.
const FOCUS_ATTEMPT_FRAMES = 30;
// A collapsed rail renders its rows again once expanded, which would drop focus.
const COLLAPSED_RAIL = '[data-state="collapsed"]';

type OpenedBy = "rail" | "panel" | null;

/**
 * Superhuman's ← shows the folders: it opens the sidebar if it is collapsed
 * (or the navigation panel on a narrow screen) and moves focus into it. While
 * there, ↑ ↓ (or J K) move between folders, Enter opens one, and → or Esc go
 * back to where focus was, closing whatever ← opened.
 */
export function useFoldersKeyboard({
  isRailOpen,
  setOpenSidebars,
  setPanelOpen,
}: {
  isRailOpen: boolean;
  setOpenSidebars: (change: (open: string[]) => string[]) => void;
  setPanelOpen: (open: boolean) => void;
}) {
  const activeRef = useRef(false);
  const openedByRef = useRef<OpenedBy>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const frameRef = useRef(0);

  const leave = useCallback(
    ({ restoreFocus }: { restoreFocus: boolean }) => {
      if (!activeRef.current) return;
      activeRef.current = false;
      cancelAnimationFrame(frameRef.current);
      if (openedByRef.current === "rail")
        setOpenSidebars((open) => open.filter((name) => name !== RAIL_NAME));
      if (openedByRef.current === "panel") setPanelOpen(false);
      openedByRef.current = null;
      const returnTo = returnFocusRef.current;
      returnFocusRef.current = null;
      if (!restoreFocus) return;
      if (returnTo?.isConnected) returnTo.focus({ preventScroll: true });
      else if (document.activeElement instanceof HTMLElement)
        document.activeElement.blur();
    },
    [setOpenSidebars, setPanelOpen],
  );

  const showFolders = useCallback(
    (event?: KeyboardEvent) => {
      if (event && !canShowFoldersFrom(event)) return;
      if (activeRef.current) {
        focusFolders();
        return;
      }
      activeRef.current = true;
      const focused = document.activeElement;
      returnFocusRef.current =
        focused instanceof HTMLElement && focused !== document.body
          ? focused
          : null;
      openedByRef.current = null;
      if (!window.matchMedia(WIDE_SCREEN).matches) {
        setPanelOpen(true);
        openedByRef.current = "panel";
      } else if (!isRailOpen) {
        setOpenSidebars((open) => [...open, RAIL_NAME]);
        openedByRef.current = "rail";
      }
      let attempts = 0;
      const tryFocus = () => {
        if (!activeRef.current) return;
        if (focusFolders() || ++attempts >= FOCUS_ATTEMPT_FRAMES) return;
        frameRef.current = requestAnimationFrame(tryFocus);
      };
      tryFocus();
    },
    [isRailOpen, setOpenSidebars, setPanelOpen],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!activeRef.current) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const root = target.closest(FOLDERS_SIDEBAR);
      if (!root || isTypingTarget(target)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;

      const key = event.key;
      if (key === "ArrowDown" || key === "j") moveFolderFocus(root, target, 1);
      else if (key === "ArrowUp" || key === "k")
        moveFolderFocus(root, target, -1);
      else if (key === "ArrowRight" || key === "Escape")
        leave({ restoreFocus: true });
      else if (key === "Enter" && target.matches("a[href]")) {
        // The link navigates; the list takes the keyboard back afterwards.
        setTimeout(() => leave({ restoreFocus: true }));
        return;
      } else if (key !== "ArrowLeft") return;
      event.preventDefault();
      // Keeps J, K and the arrows from also moving the conversation list.
      event.stopPropagation();
    };
    // Focus moved out by the mouse ends keyboard mode without stealing it back.
    const onFocusIn = (event: FocusEvent) => {
      if (!activeRef.current) return;
      if (
        event.target instanceof Element &&
        event.target.closest(FOLDERS_SIDEBAR)
      )
        return;
      leave({ restoreFocus: false });
    };
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("focusin", onFocusIn);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("focusin", onFocusIn);
      cancelAnimationFrame(frameRef.current);
    };
  }, [leave]);

  return showFolders;
}

/** ← stays a text key in fields, the composer, menus and selected text. */
export function canShowFoldersFrom(event: KeyboardEvent) {
  if (event.isComposing || isTypingTarget(event.target)) return false;
  if (window.getSelection()?.isCollapsed === false) return false;
  return !(
    event.target instanceof Element &&
    event.target.closest(ARROW_KEY_WIDGETS) &&
    !event.target.closest(FOLDERS_SIDEBAR)
  );
}

function focusFolders() {
  const root = findVisibleFoldersRoot();
  if (!root) return false;
  const items = getFolderItems(root);
  const current =
    items.find((item) => item.getAttribute("aria-current") === "page") ??
    items[0];
  if (!current) return false;
  current.focus();
  return document.activeElement === current;
}

function findVisibleFoldersRoot() {
  return Array.from(
    document.querySelectorAll<HTMLElement>(FOLDERS_SIDEBAR),
  ).find(
    (root) => root.getClientRects().length > 0 && !root.closest(COLLAPSED_RAIL),
  );
}

function getFolderItems(root: Element) {
  return Array.from(root.querySelectorAll<HTMLElement>(FOLDER_ITEMS)).filter(
    (item) => item.getClientRects().length > 0,
  );
}

function moveFolderFocus(root: Element, from: Element, step: 1 | -1) {
  const items = getFolderItems(root);
  const index = items.findIndex((item) => item === from || item.contains(from));
  const next =
    index === -1
      ? items[0]
      : items[Math.max(0, Math.min(items.length - 1, index + step))];
  next?.focus();
  next?.scrollIntoView({ block: "nearest" });
}
