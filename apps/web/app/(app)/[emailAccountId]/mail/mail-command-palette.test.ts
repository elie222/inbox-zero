import { setupI18n } from "@lingui/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildMailCommandPalette } from "./mail-command-palette";

const i18n = setupI18n({ locale: "en", messages: { en: {} } });

const actions = {
  archive: vi.fn(),
  forward: vi.fn(),
  label: vi.fn(),
  markRead: vi.fn(),
  markSpam: vi.fn(),
  markUnread: vi.fn(),
  move: vi.fn(),
  openSnooze: vi.fn(),
  openExternal: vi.fn(),
  trash: vi.fn(),
  toggleAutoArchive: vi.fn(),
  unsubscribe: vi.fn(),
};

describe("buildMailCommandPalette", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("targets the highlighted row when no checkbox selection exists", () => {
    const commands = buildMailCommandPalette({
      i18n,
      actions,
      hasRead: false,
      hasUnread: true,
      targetCount: 1,
    });

    expect(
      commands.find((command) => command.id === "mail-archive"),
    ).toMatchObject({ label: "Mark done" });
    expect(commands.map((command) => command.id)).toEqual(
      expect.arrayContaining(["mail-mark-read", "mail-snooze"]),
    );
    expect(commands.map((command) => command.id)).not.toContain(
      "mail-mark-unread",
    );
  });

  it("offers Mute, or Unmute when every target is muted, on Shift+M", () => {
    const mute = vi.fn();
    const unmute = vi.fn();
    const muteCommands = buildMailCommandPalette({
      i18n,
      actions: { ...actions, mute },
      hasRead: true,
      hasUnread: false,
      targetCount: 2,
    });
    const muteCommand = muteCommands.find(
      (command) => command.id === "mail-mute",
    );
    expect(muteCommand).toMatchObject({
      label: "Mute 2 conversations",
      shortcut: "⇧M",
    });
    expect(muteCommands.map((command) => command.id)).not.toContain(
      "mail-unmute",
    );
    muteCommand?.action();
    expect(mute).toHaveBeenCalledOnce();

    const unmuteCommands = buildMailCommandPalette({
      i18n,
      actions: { ...actions, mute, unmute },
      hasRead: true,
      hasUnread: false,
      targetCount: 1,
    });
    expect(
      unmuteCommands.find((command) => command.id === "mail-unmute"),
    ).toMatchObject({ label: "Unmute", shortcut: "⇧M" });
    expect(unmuteCommands.map((command) => command.id)).not.toContain(
      "mail-mute",
    );

    const neither = buildMailCommandPalette({
      i18n,
      actions,
      hasRead: true,
      hasUnread: false,
      targetCount: 1,
    }).map((command) => command.id);
    expect(neither).not.toContain("mail-mute");
    expect(neither).not.toContain("mail-unmute");
  });

  it("offers print and open links & attachments for the open conversation", () => {
    const print = vi.fn();
    const openLinksAndAttachments = vi.fn();
    const commands = buildMailCommandPalette({
      i18n,
      actions: { ...actions, print, openLinksAndAttachments },
      hasRead: false,
      hasUnread: true,
      targetCount: 1,
    });

    const printCommand = commands.find(
      (command) => command.id === "mail-print",
    );
    const openCommand = commands.find(
      (command) => command.id === "mail-open-links-and-attachments",
    );
    expect(printCommand).toMatchObject({ label: "Print", shortcut: "⌘P" });
    expect(openCommand).toMatchObject({
      label: "Open links & attachments",
      shortcut: "⌘O",
    });
    printCommand?.action();
    openCommand?.action();
    expect(print).toHaveBeenCalledOnce();
    expect(openLinksAndAttachments).toHaveBeenCalledOnce();
  });

  it("leaves print and open links out for a multi-selection", () => {
    const commands = buildMailCommandPalette({
      i18n,
      actions: {
        ...actions,
        print: vi.fn(),
        openLinksAndAttachments: vi.fn(),
      },
      hasRead: false,
      hasUnread: true,
      targetCount: 3,
    });

    expect(commands.map((command) => command.id)).not.toContain("mail-print");
    expect(commands.map((command) => command.id)).not.toContain(
      "mail-open-links-and-attachments",
    );
  });

  it.each([
    [true, "Turn off Auto Summarize"],
    [false, "Turn on Auto Summarize"],
  ])("names the Auto Summarize toggle by its next state (on: %s)", (autoSummarize, label) => {
    const toggleAutoSummarize = vi.fn();
    const commands = buildMailCommandPalette({
      i18n,
      actions: { ...actions, toggleAutoSummarize },
      autoSummarize,
      hasRead: false,
      hasUnread: true,
      targetCount: 1,
    });

    const command = commands.find((item) => item.id === "mail-auto-summarize");
    expect(command).toMatchObject({ label, shortcut: "I" });
    command?.action();
    expect(toggleAutoSummarize).toHaveBeenCalledOnce();
  });

  it("offers moving back to the inbox instead of archiving archived conversations", () => {
    const moveToInbox = vi.fn();
    const commands = buildMailCommandPalette({
      i18n,
      actions: { ...actions, moveToInbox },
      hasRead: true,
      hasUnread: false,
      targetCount: 2,
    });

    expect(commands.map((command) => command.id)).not.toContain("mail-archive");
    expect(
      commands.find((command) => command.id === "mail-move-to-inbox"),
    ).toMatchObject({ label: "Mark 2 conversations not done" });
  });

  it("labels commands for the full multi-selection", () => {
    const commands = buildMailCommandPalette({
      i18n,
      actions,
      hasRead: true,
      hasUnread: true,
      targetCount: 3,
    });

    expect(
      commands.find((command) => command.id === "mail-archive"),
    ).toMatchObject({ label: "Mark 3 conversations done" });
    expect(commands.map((command) => command.id)).toEqual(
      expect.arrayContaining([
        "mail-mark-read",
        "mail-mark-unread",
        "mail-snooze",
      ]),
    );

    const snooze = commands.find((command) => command.id === "mail-snooze");
    expect(snooze).toMatchObject({
      label: "Remind me about 3 conversations",
      shortcut: "H",
      closeOnSelect: false,
    });
    snooze?.action();
    expect(actions.openSnooze).toHaveBeenCalledOnce();
  });

  it("returns no mail actions for an empty list", () => {
    expect(
      buildMailCommandPalette({
        i18n,
        actions,
        hasRead: false,
        hasUnread: false,
        targetCount: 0,
      }),
    ).toEqual([]);
  });

  it("only exposes actions supported by the active mail source", () => {
    const commands = buildMailCommandPalette({
      i18n,
      actions: { archive: actions.archive },
      hasRead: true,
      hasUnread: true,
      targetCount: 1,
    });

    expect(commands.map((command) => command.id)).toEqual(["mail-archive"]);
  });

  it("includes the reader actions with their shortcut hints", () => {
    const commands = buildMailCommandPalette({
      i18n,
      actions,
      hasRead: true,
      hasUnread: false,
      isAutoArchived: false,
      isAutoArchiveDisabled: false,
      isUnsubscribeDisabled: true,
      openExternalLabel: "Open in Gmail",
      targetCount: 1,
    });

    expect(commands.map(({ id }) => id)).toEqual(
      expect.arrayContaining([
        "mail-forward",
        "mail-label",
        "mail-move",
        "mail-mark-unread",
        "mail-delete",
        "mail-mark-spam",
        "mail-unsubscribe",
        "mail-auto-archive",
        "mail-open-external",
      ]),
    );
    expect(commands.find(({ id }) => id === "mail-forward")).toMatchObject({
      shortcut: "F",
    });
    expect(commands.find(({ id }) => id === "mail-label")).toMatchObject({
      shortcut: "L",
    });
    expect(commands.find(({ id }) => id === "mail-move")).toMatchObject({
      shortcut: "V",
    });
    expect(commands.find(({ id }) => id === "mail-mark-unread")).toMatchObject({
      shortcut: "U",
    });
    expect(commands.find(({ id }) => id === "mail-unsubscribe")).toMatchObject({
      disabled: true,
    });
    expect(commands.find(({ id }) => id === "mail-auto-archive")).toMatchObject(
      { label: "Auto archive future emails", disabled: false },
    );
    expect(
      commands.find(({ id }) => id === "mail-open-external"),
    ).toMatchObject({ label: "Open in Gmail", shortcut: "G G" });
  });

  it("offers Create event for one conversation and the calendar with their keys", () => {
    const createEvent = vi.fn();
    const toggleCalendar = vi.fn();
    const single = buildMailCommandPalette({
      i18n,
      actions: { ...actions, createEvent, toggleCalendar },
      hasRead: true,
      hasUnread: false,
      targetCount: 1,
    });

    expect(
      single.find((command) => command.id === "mail-create-event"),
    ).toMatchObject({ label: "Create event", shortcut: "B" });
    expect(
      single.find((command) => command.id === "mail-calendar"),
    ).toMatchObject({ label: "Calendar", shortcut: "0" });
    single.find((command) => command.id === "mail-create-event")?.action();
    expect(createEvent).toHaveBeenCalledOnce();

    const several = buildMailCommandPalette({
      i18n,
      actions: { ...actions, createEvent, toggleCalendar },
      hasRead: true,
      hasUnread: false,
      targetCount: 3,
    });
    expect(several.map((command) => command.id)).not.toContain(
      "mail-create-event",
    );
    expect(several.map((command) => command.id)).toContain("mail-calendar");
  });

  it("offers Write with AI for one open conversation with its key", () => {
    const writeWithAi = vi.fn();
    const build = (targetCount: number) =>
      buildMailCommandPalette({
        i18n,
        actions: { ...actions, writeWithAi },
        hasRead: true,
        hasUnread: false,
        targetCount,
      });

    const command = build(1).find(({ id }) => id === "mail-write-with-ai");
    expect(command).toMatchObject({ label: "Write with AI" });
    expect(command?.shortcut).toMatch(/J$/);
    command?.action();
    expect(writeWithAi).toHaveBeenCalledOnce();
    expect(build(2).some(({ id }) => id === "mail-write-with-ai")).toBe(false);
  });

  it("labels the auto-archive action from its current state", () => {
    const commands = buildMailCommandPalette({
      i18n,
      actions: { archive: actions.archive, toggleAutoArchive: vi.fn() },
      hasRead: false,
      hasUnread: true,
      isAutoArchived: true,
      targetCount: 1,
    });

    expect(commands.find(({ id }) => id === "mail-auto-archive")).toMatchObject(
      { label: "Disable auto archive" },
    );
  });
});
