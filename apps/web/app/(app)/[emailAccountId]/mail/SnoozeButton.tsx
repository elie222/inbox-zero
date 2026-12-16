"use client";

import { useLingui } from "@lingui/react/macro";
import { useSetAtom } from "jotai";
import { ClockIcon } from "lucide-react";
import { Tooltip } from "@/components/Tooltip";
import { Button } from "@/components/ui/button";
import { commandPalettePageAtom } from "@/store/command-palette";

export function SnoozeButton({ compact = false }: { compact?: boolean }) {
  const { t } = useLingui();
  const setPage = useSetAtom(commandPalettePageAtom);
  const label = t`Snooze`;

  return (
    <Tooltip shortcuts={["snooze"]}>
      <Button
        aria-label={label}
        aria-haspopup="dialog"
        size={compact ? "iconSm" : "xs-2"}
        variant="ghost"
        className={compact ? "text-muted-foreground" : "gap-1.5"}
        onClick={() => setPage("snooze")}
      >
        <ClockIcon className="size-3.5" />
        {!compact && label}
      </Button>
    </Tooltip>
  );
}
