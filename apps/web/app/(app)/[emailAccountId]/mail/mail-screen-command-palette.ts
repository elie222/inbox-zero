import type { I18n } from "@lingui/core";
import { t } from "@lingui/core/macro";
import { BellIcon, SplitIcon } from "lucide-react";
import type { Command } from "@/lib/commands/types";

/**
 * ⌘K commands that act on the view or the account rather than on selected
 * mail, under Superhuman's names.
 */
export function buildMailScreenCommandPalette({
  actions,
  i18n,
}: {
  actions: {
    newSplitFromSearch?: () => void;
    notifications?: () => void;
  };
  i18n: I18n;
}): Command[] {
  const commands: Command[] = [];

  if (actions.newSplitFromSearch) {
    commands.push({
      id: "mail-new-split-from-search",
      label: t(i18n)`New Split Inbox from search`,
      icon: SplitIcon,
      section: "actions",
      priority: 5,
      keywords: ["split", "inbox", "search", "tab", "new", "create"],
      action: actions.newSplitFromSearch,
    });
  }

  if (actions.notifications) {
    commands.push({
      id: "notifications",
      label: t(i18n)`Notifications`,
      icon: BellIcon,
      section: "settings",
      keywords: [
        "notifications",
        "notify",
        "alerts",
        "push",
        "priority",
        "mute",
        "off",
      ],
      action: actions.notifications,
    });
  }

  return commands;
}
