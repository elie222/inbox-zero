"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import { useAtom } from "jotai";
import { Kbd } from "@/components/Kbd";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  formatShortcutAlternates,
  formatShortcutKeys,
  getShortcutGroups,
  MAIL_SHORTCUT_SCOPES,
  SHORTCUT_GROUP_LABELS,
} from "@/lib/shortcuts/registry";
import { shortcutsDialogOpenAtom } from "@/store/command-palette";
import { getInboxZeroDesktopApp } from "@/utils/desktop-app";

/**
 * Rendered straight from the shortcut registry, so a binding can never be
 * documented here without also being bound — or bound without being documented.
 */
export function ShortcutsDialog() {
  const { i18n, t } = useLingui();
  const [open, setOpen] = useAtom(shortcutsDialogOpenAtom);
  const [isDesktopApp, setIsDesktopApp] = useState(false);
  const groups = getShortcutGroups(MAIL_SHORTCUT_SCOPES, { isDesktopApp });

  const layoutMap = useKeyboardLayoutMap(open);

  useEffect(() => {
    setIsDesktopApp(Boolean(getInboxZeroDesktopApp()));
  }, []);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <Trans>Keyboard shortcuts</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>Everything here works without the mouse.</Trans>
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-6 sm:grid-cols-2">
          {groups.map(({ group, shortcuts }) => (
            <div key={group} className="flex flex-col gap-2">
              <div className="text-xs font-semibold text-primary">
                {i18n._(SHORTCUT_GROUP_LABELS[group])}
              </div>
              {shortcuts.map((shortcut) => {
                const alternates = formatShortcutAlternates(
                  shortcut,
                  layoutMap,
                );
                return (
                  <div key={shortcut.id} className="flex items-center gap-3">
                    <span className="flex shrink-0 items-center gap-1">
                      <Kbd className="min-w-9">
                        {formatShortcutKeys(shortcut)}
                      </Kbd>
                      {alternates ? (
                        <span
                          className="flex items-center gap-1"
                          title={t`Alternative for keyboards where the first key needs Shift, Option or AltGr`}
                        >
                          <span className="text-muted-foreground text-xs">
                            <Trans>or</Trans>
                          </span>
                          <Kbd className="min-w-9">{alternates}</Kbd>
                        </span>
                      ) : null}
                    </span>
                    <span className="text-sm text-foreground">
                      {i18n._(shortcut.label)}
                    </span>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}

type KeyboardWithLayoutMap = {
  getLayoutMap?: () => Promise<ReadonlyMap<string, string>>;
};

/**
 * What the user's layout prints on each physical key, so an alternate bound
 * by position reads Ö on a German keyboard and Ø on a Norwegian one. Only
 * Chromium browsers and the desktop app can tell; elsewhere the browser
 * language decides whether, and as what, such an alternate is shown.
 */
function useKeyboardLayoutMap(enabled: boolean) {
  const [layoutMap, setLayoutMap] = useState<ReadonlyMap<string, string>>();

  useEffect(() => {
    if (!enabled) return;
    const keyboard = (
      navigator as Navigator & { keyboard?: KeyboardWithLayoutMap }
    ).keyboard;
    if (!keyboard?.getLayoutMap) return;
    let cancelled = false;
    keyboard
      .getLayoutMap()
      .then((map) => {
        if (!cancelled) setLayoutMap(map);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  return layoutMap;
}
