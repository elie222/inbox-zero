"use client";

import { useLingui } from "@lingui/react/macro";
import { ClockIcon } from "lucide-react";
import { Tooltip } from "@/components/Tooltip";
import { buttonVariants } from "@/components/ui/button";

export function SnoozeButton({
  onClick,
  compactClassName,
}: {
  onClick: () => void;
  compactClassName?: string;
}) {
  const { t } = useLingui();
  const label = t`Snooze`;

  return (
    <Tooltip hide={!compactClassName} shortcuts={["snooze"]}>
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
        onClick={onClick}
      >
        <ClockIcon className="size-3.5" />
        {!compactClassName && label}
      </button>
    </Tooltip>
  );
}
