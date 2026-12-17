import { setupI18n } from "@lingui/core";
import { describe, expect, it, vi } from "vitest";
import { buildMailScreenCommandPalette } from "./mail-screen-command-palette";

const i18n = setupI18n({ locale: "en", messages: { en: {} } });

describe("buildMailScreenCommandPalette", () => {
  it("offers Superhuman's New Split Inbox from search and Notifications", () => {
    const newSplitFromSearch = vi.fn();
    const notifications = vi.fn();
    const commands = buildMailScreenCommandPalette({
      actions: { newSplitFromSearch, notifications },
      i18n,
    });
    expect(
      commands.map(({ id, label, section }) => ({ id, label, section })),
    ).toEqual([
      {
        id: "mail-new-split-from-search",
        label: "New Split Inbox from search",
        section: "actions",
      },
      { id: "notifications", label: "Notifications", section: "settings" },
    ]);
    commands[0].action();
    commands[1].action();
    expect(newSplitFromSearch).toHaveBeenCalledOnce();
    expect(notifications).toHaveBeenCalledOnce();
  });

  it("leaves out a command whose action is unavailable", () => {
    expect(
      buildMailScreenCommandPalette({ actions: {}, i18n }).map((c) => c.id),
    ).toEqual([]);
    expect(
      buildMailScreenCommandPalette({
        actions: { notifications: () => {} },
        i18n,
      }).map((c) => c.id),
    ).toEqual(["notifications"]);
  });
});
