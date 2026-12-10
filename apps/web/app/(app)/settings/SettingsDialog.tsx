"use client";

import dynamic from "next/dynamic";
import { Trans } from "@lingui/react/macro";
import { useEffect } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useSettingsDialog } from "@/hooks/useSettingsDialog";
import { getInboxZeroDesktopApp } from "@/utils/desktop-app";

const SettingsContent = dynamic(
  () =>
    import("@/app/(app)/settings/SettingsContent").then(
      (mod) => mod.SettingsContent,
    ),
  { ssr: false },
);

export function SettingsDialog() {
  const { isSettingsOpen, openSettings, closeSettings } = useSettingsDialog();

  useEffect(
    () => getInboxZeroDesktopApp()?.onOpenSettings?.(openSettings),
    [openSettings],
  );

  return (
    <Dialog
      open={isSettingsOpen}
      onOpenChange={(open) => {
        if (!open) closeSettings();
      }}
    >
      <DialogContent className="max-h-[85vh] max-w-3xl grid-rows-[auto_minmax(0,1fr)] gap-0 overflow-hidden p-0">
        <DialogHeader className="border-b px-6 py-4">
          <DialogTitle>
            <Trans>Settings</Trans>
          </DialogTitle>
        </DialogHeader>
        <div className="overflow-y-auto px-6 py-6">
          {isSettingsOpen && <SettingsContent />}
        </div>
      </DialogContent>
    </Dialog>
  );
}
