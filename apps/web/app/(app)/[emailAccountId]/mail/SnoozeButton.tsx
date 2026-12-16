"use client";

import { useLingui } from "@lingui/react/macro";
import { useSetAtom } from "jotai";
import { ClockIcon } from "lucide-react";
import { Tooltip } from "@/components/Tooltip";
import { buttonVariants } from "@/components/ui/button";
import { commandPalettePageAtom } from "@/store/command-palette";

export function SnoozeButton({
  compactClassName,
}: {
  compactClassName?: string;
}) {
  const { t } = useLingui();
  const setPage = useSetAtom(commandPalettePageAtom);
  const label = t`Snooze`;

  return (
    <Tooltip shortcuts={["snooze"]}>
      <button
        type="button"
        aria-label={label}
        aria-haspopup="dialog"
        className={
          compactClassName ??
          buttonVariants({
            size: "xs-2",
            variant: "ghost",
            className: "gap-1.5",
          })
        }
        onClick={() => setPage("snooze")}
      >
        <ClockIcon className="size-3.5" />
        {!compactClassName && label}
      </button>
    </Tooltip>
  );
}
