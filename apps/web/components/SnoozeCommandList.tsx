"use client";

import { useLingui } from "@lingui/react/macro";
import { buildSnoozeCommandPalette } from "@/app/(app)/[emailAccountId]/mail/snooze-command-palette";
import {
  CommandEmpty,
  CommandGroup,
  CommandItem,
} from "@/components/ui/command";
import type { Command } from "@/lib/commands/types";

export function SnoozeCommandList({
  search,
  onSnooze,
  onExecute,
}: {
  search: string;
  onSnooze: (until: Date) => void;
  onExecute: (command: Command) => void;
}) {
  const { t, i18n } = useLingui();
  const commands = buildSnoozeCommandPalette({
    onSnooze,
    query: search,
    i18n,
  });

  return (
    <>
      <CommandEmpty>{t`Try a date like tomorrow at 3pm.`}</CommandEmpty>
      {commands.length > 0 ? (
        <CommandGroup heading={t`Snooze until`}>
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
