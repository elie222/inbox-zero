"use client";

import { useLingui } from "@lingui/react/macro";
import type { SnoozeMode } from "@inboxzero/mail-core/commands";
import {
  buildSnoozeCommandPalette,
  type DatedSnoozeMode,
} from "@/app/(app)/[emailAccountId]/mail/snooze-command-palette";
import {
  CommandEmpty,
  CommandGroup,
  CommandItem,
} from "@/components/ui/command";
import type { Command } from "@/lib/commands/types";

export function SnoozeCommandList({
  search,
  mode,
  supportsModes,
  onSnooze,
  onExecute,
}: {
  search: string;
  /** Applies to dated choices; Someday always parks with no date. */
  mode: DatedSnoozeMode;
  /** False when the mail engine cannot store a mode: timed reminders only. */
  supportsModes: boolean;
  onSnooze: (until: Date | null, mode?: SnoozeMode) => void;
  onExecute: (command: Command) => void;
}) {
  const { t, i18n } = useLingui();
  const commands = buildSnoozeCommandPalette({
    mode,
    supportsModes,
    onSnooze,
    query: search,
    i18n,
  });

  return (
    <>
      <CommandEmpty>{t`Try a date like tomorrow at 3pm.`}</CommandEmpty>
      {commands.length > 0 ? (
        <CommandGroup heading={t`Remind me`}>
          {commands.map((command) => (
            <CommandItem
              key={command.id}
              value={`${command.id} ${command.label} ${command.keywords?.join(" ") || ""}`}
              disabled={command.disabled}
              onSelect={() => onExecute(command)}
            >
              <span className="flex-1">{command.label}</span>
              {command.description && (
                <span className="ml-3 shrink-0 text-xs text-muted-foreground">
                  {command.description}
                </span>
              )}
            </CommandItem>
          ))}
        </CommandGroup>
      ) : null}
    </>
  );
}
