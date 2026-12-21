"use client";

import { useLingui } from "@lingui/react/macro";
import { useEffect } from "react";
import { toast } from "sonner";
import {
  findClickedShortcut,
  shortcutCoachingKeys,
  takeShortcutCoaching,
} from "@/lib/shortcuts/shortcut-coaching";

/**
 * Mounted once, app-wide: after a mouse click on a control that has a
 * shortcut, shows "Next time press E" (at most once per action per day).
 * Devices without a mouse or trackpad never see it.
 */
export function ShortcutCoach() {
  const { t } = useLingui();

  useEffect(() => {
    if (
      typeof window.matchMedia === "function" &&
      !window.matchMedia("(any-pointer: fine)").matches
    )
      return;

    // Capture, so the control is still in the page when a menu closes on it.
    const onClick = (event: MouseEvent) => {
      const id = findClickedShortcut(event);
      if (!id || !takeShortcutCoaching(id)) return;
      const keys = shortcutCoachingKeys(id);
      toast(t`Next time press ${keys}`, {
        id: "shortcut-coaching",
        duration: 3500,
      });
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [t]);

  return null;
}
