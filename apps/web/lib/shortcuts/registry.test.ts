// @vitest-environment jsdom

import { setupI18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertNoShortcutConflicts,
  buildShortcutPaletteCommands,
  createSequencePrefixTracker,
  findShortcutConflicts,
  formatShortcutKeys,
  getShortcut,
  getShortcutKeyLabels,
  getShortcutGroups,
  isTypingTarget,
  SEQUENCE_TIMEOUT_MS,
  type ShortcutEntry,
  SHORTCUTS,
} from "./registry";

const i18n = setupI18n({ locale: "en", messages: { en: {} } });

describe("shortcut registry", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it("gives every key a single owner", () => {
    expect(findShortcutConflicts(SHORTCUTS)).toEqual([]);
  });

  it("lists every shortcut in exactly one desktop help group", () => {
    const grouped = getShortcutGroups(["global", "mail"], {
      isDesktopApp: true,
    }).flatMap(({ shortcuts }) => shortcuts);

    expect(grouped).toHaveLength(SHORTCUTS.length);
    expect(new Set(grouped.map((entry) => entry.id)).size).toBe(
      SHORTCUTS.length,
    );
  });

  it("only lists account switching shortcuts in the desktop app", () => {
    const webIds = getShortcutGroups(["global", "mail"], {
      isDesktopApp: false,
    }).flatMap(({ shortcuts }) => shortcuts.map((shortcut) => shortcut.id));
    const desktopIds = getShortcutGroups(["global", "mail"], {
      isDesktopApp: true,
    }).flatMap(({ shortcuts }) => shortcuts.map((shortcut) => shortcut.id));

    expect(webIds).not.toContain("switchAccount");
    expect(webIds).not.toContain("switchAllAccounts");
    expect(desktopIds).toContain("switchAccount");
    expect(desktopIds).toContain("switchAllAccounts");
  });

  it("leaves mail shortcuts out of a global-only surface", () => {
    const grouped = getShortcutGroups(["global"]).flatMap(
      ({ shortcuts }) => shortcuts,
    );

    expect(grouped.every((entry) => entry.scope === "global")).toBe(true);
    expect(grouped.map((entry) => entry.id)).toContain("commandPalette");
  });

  it("renders keys the way the help dialog and palette show them", () => {
    expect(formatShortcutKeys(getShortcut("next"))).toBe("J / ↓");
    expect(formatShortcutKeys(getShortcut("commandPalette"))).toBe("⌘K");
    expect(formatShortcutKeys(getShortcut("search"))).toBe("/");
    expect(formatShortcutKeys(getShortcut("selectAll"))).toBe("⌘A");
    expect(formatShortcutKeys(getShortcut("send"))).toBe("⌘↵");
    expect(formatShortcutKeys(getShortcut("sendAndMarkDone"))).toBe("⌘⇧↵");
    expect(formatShortcutKeys(getShortcut("sendLater"))).toBe("⌘⇧L");
    expect(formatShortcutKeys(getShortcut("remindMe"))).toBe("⌘⇧H");
    expect(formatShortcutKeys(getShortcut("attachFiles"))).toBe("⌘⇧A");
    expect(formatShortcutKeys(getShortcut("discardDraft"))).toBe("⌘⇧,");
    expect(formatShortcutKeys(getShortcut("backToApp"))).toBe("G Z");
    expect(formatShortcutKeys(getShortcut("delete"))).toBe("#");
    expect(formatShortcutKeys(getShortcut("toggleRead"))).toBe("U");
    expect(formatShortcutKeys(getShortcut("move"))).toBe("V");
    expect(formatShortcutKeys(getShortcut("toggleLayout"))).toBe("⇧V");
    expect(formatShortcutKeys(getShortcut("markSpam"))).toBe("!");
    expect(formatShortcutKeys(getShortcut("openExternal"))).toBe("G G");
    expect(formatShortcutKeys(getShortcut("forward"))).toBe("F");
  });

  // Superhuman's keys, so muscle memory carries over.
  it.each([
    ["goToInbox", "G I"],
    ["goToStarred", "G S"],
    ["goToDrafts", "G D"],
    ["goToSent", "G T"],
    ["goToDone", "G E"],
    ["goToReminders", "G H"],
    ["goToSpam", "G !"],
    ["goToTrash", "G #"],
    ["goToAllMail", "G A"],
    ["goToLabel", "G L"],
    ["goToSnippets", "G ;"],
    ["goToOther", "G O"],
    ["goToScheduled", "G U"],
    ["archive", "E"],
    ["markNotDone", "⇧E"],
    ["snooze", "H"],
    ["unsubscribe", "⌘U"],
    ["removeLabel", "Y"],
    ["removeAllLabels", "⇧Y"],
    ["expandMessage", "O"],
    ["expandAllMessages", "⇧O"],
    ["nextMessage", "N"],
    ["filterUnread", "⇧U"],
    ["filterStarred", "⇧S"],
    ["filterImportant", "⇧I"],
    ["composePopOut", "⇧C"],
    ["focusTo", "⌘⇧O"],
    ["focusCc", "⌘⇧C"],
    ["focusBcc", "⌘⇧B"],
    ["focusFrom", "⌘⇧F"],
    ["focusSubject", "⌘⇧S"],
    ["focusBody", "⌘⇧M"],
    ["moveToBcc", "⌘⇧I"],
    ["insertSnippet", "⌘;"],
    ["switchToDraft", "⌘D"],
    ["popOutDraft", "⌘⇧P"],
    ["copyPageLink", "⌃/"],
  ] as const)("binds %s to Superhuman's %s", (id, keys) => {
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue("Macintosh");
    expect(formatShortcutKeys(getShortcut(id))).toBe(keys);
  });

  it("keeps Inbox Zero's own features off Superhuman's keys", () => {
    expect(formatShortcutKeys(getShortcut("toggleAutoArchive"))).toBe("⇧A");
    expect(formatShortcutKeys(getShortcut("copyEmail"))).toBe("⇧D");
  });

  it.each([
    ["Macintosh", "⌘", "⌘"],
    ["Windows NT 10.0", "Ctrl+", "Ctrl"],
    ["X11; Linux x86_64", "Ctrl+", "Ctrl"],
  ])("shows the account modifier for %s", (userAgent, hint, label) => {
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(userAgent);

    expect(formatShortcutKeys(getShortcut("switchAccount"))).toBe(`${hint}1–9`);
    expect(formatShortcutKeys(getShortcut("switchAllAccounts"))).toBe(
      `${hint}0`,
    );
    expect(getShortcutKeyLabels("switchAccount")).toEqual([label, "1–9"]);
    expect(getShortcutKeyLabels("switchAllAccounts")).toEqual([label, "0"]);
  });

  it("splits keys into one spelled-out label per block", () => {
    expect(getShortcutKeyLabels("send")).toEqual(["⌘", "enter"]);
    expect(getShortcutKeyLabels("sendAndMarkDone")).toEqual([
      "⌘",
      "shift",
      "enter",
    ]);
    expect(getShortcutKeyLabels("sendLater")).toEqual(["⌘", "shift", "L"]);
    expect(getShortcutKeyLabels("goToAllMail")).toEqual(["G", "A"]);
  });
});

describe("findShortcutConflicts", () => {
  it("flags two shortcuts owning the same key in one scope", () => {
    const conflicts = findShortcutConflicts([
      buildEntry({ id: "archive", keys: ["e"] }),
      buildEntry({ id: "expand", keys: ["e"] }),
    ]);

    expect(conflicts).toEqual([{ key: "e", ids: ["archive", "expand"] }]);
  });

  it("flags a global shortcut colliding with a mail shortcut", () => {
    const conflicts = findShortcutConflicts([
      buildEntry({ id: "compose", keys: ["c"], scope: "global" }),
      buildEntry({ id: "categorize", keys: ["c"], scope: "mail" }),
    ]);

    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].ids).toEqual(["compose", "categorize"]);
  });

  it("flags a plain binding that swallows a sequence prefix", () => {
    const conflicts = findShortcutConflicts([
      buildEntry({ id: "backToApp", keys: ["g>a"] }),
      buildEntry({ id: "goToInbox", keys: ["g"] }),
    ]);

    expect(conflicts).toEqual([{ key: "g", ids: ["backToApp", "goToInbox"] }]);
  });

  it("lets two sequences share a prefix", () => {
    const conflicts = findShortcutConflicts([
      buildEntry({ id: "backToApp", keys: ["g>a"] }),
      buildEntry({ id: "goToInbox", keys: ["g>i"] }),
    ]);

    expect(conflicts).toEqual([]);
  });

  it("throws naming both shortcuts", () => {
    expect(() =>
      assertNoShortcutConflicts([
        buildEntry({ id: "archive", keys: ["e"] }),
        buildEntry({ id: "expand", keys: ["e"] }),
      ]),
    ).toThrow(/archive, expand/);
  });
});

describe("isTypingTarget", () => {
  it.each(["input", "textarea", "select"])("guards <%s>", (tagName) => {
    expect(isTypingTarget(document.createElement(tagName))).toBe(true);
  });

  it("guards contenteditable, including nested nodes", () => {
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    const child = document.createElement("span");
    editable.append(child);
    document.body.append(editable);

    expect(isTypingTarget(editable)).toBe(true);
    expect(isTypingTarget(child)).toBe(true);

    editable.remove();
  });

  it("guards elements that behave like a text box", () => {
    const element = document.createElement("div");
    element.setAttribute("role", "textbox");

    expect(isTypingTarget(element)).toBe(true);
  });

  it("lets shortcuts through for everything else", () => {
    expect(isTypingTarget(document.createElement("button"))).toBe(false);
    expect(isTypingTarget(document.body)).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
  });
});

describe("createSequencePrefixTracker", () => {
  it("keeps the prefix pending inside the window", () => {
    let now = 0;
    const tracker = createSequencePrefixTracker(() => now);

    tracker.start("g");
    now = SEQUENCE_TIMEOUT_MS - 1;

    expect(tracker.pending()?.prefix).toBe("g");
  });

  it("drops the prefix once the window closes", () => {
    let now = 0;
    const tracker = createSequencePrefixTracker(() => now);

    tracker.start("g");
    now = SEQUENCE_TIMEOUT_MS;

    expect(tracker.pending()).toBeNull();
  });

  it("clears an expired prefix instead of hiding it", () => {
    let now = 0;
    const tracker = createSequencePrefixTracker<{ target: object }>(() => now);

    tracker.start("g", { target: {} });
    expect(tracker.pending()?.context).not.toBeNull();
    now = SEQUENCE_TIMEOUT_MS;

    expect(tracker.pending()).toBeNull();
    // Turning the clock back shows the expiry cleared the prefix rather than
    // filtering it out on each read.
    now = 0;
    expect(tracker.pending()).toBeNull();
  });

  it("drops the stored context with an abandoned or restarted prefix", () => {
    const tracker = createSequencePrefixTracker<string>();

    tracker.start("g", "first");
    tracker.clear();
    expect(tracker.pending()).toBeNull();

    tracker.start("g", "second");
    tracker.start("g");
    expect(tracker.pending()).toEqual({ prefix: "g", context: null });
  });

  it("drops the prefix when the sequence is abandoned", () => {
    const tracker = createSequencePrefixTracker();

    tracker.start("g");
    tracker.clear();

    expect(tracker.pending()).toBeNull();
  });

  it("reads the prefix and its context at one moment", () => {
    // Each clock read moves past the window's last millisecond.
    const reads = [0, SEQUENCE_TIMEOUT_MS - 1, SEQUENCE_TIMEOUT_MS];
    const tracker = createSequencePrefixTracker<string>(
      () => reads.shift() ?? SEQUENCE_TIMEOUT_MS,
    );

    tracker.start("g", "keydown");

    expect(tracker.pending()).toEqual({ prefix: "g", context: "keydown" });
    expect(tracker.pending()).toBeNull();
  });
});

describe("buildShortcutPaletteCommands", () => {
  it("surfaces a shortcut once its handler is registered", () => {
    expect(buildShortcutPaletteCommands({}, i18n)).toEqual([]);

    const archive = vi.fn();
    const [command, ...rest] = buildShortcutPaletteCommands({ archive }, i18n);

    expect(rest).toEqual([]);
    expect(command).toMatchObject({
      id: "archive",
      label: "Mark done",
      section: "actions",
      shortcut: "E",
    });

    command.action();
    expect(archive).toHaveBeenCalledOnce();
  });

  it("leaves shortcuts without palette metadata out", () => {
    const commands = buildShortcutPaletteCommands({ reply: vi.fn() }, i18n);

    expect(commands.map((command) => command.id)).not.toContain("reply");
  });

  it("surfaces keyboard shortcuts in the palette when help is registered", () => {
    const help = vi.fn();
    const commands = buildShortcutPaletteCommands({ help }, i18n);

    expect(commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "help",
          label: "Keyboard shortcuts",
          section: "settings",
          shortcut: "?",
        }),
      ]),
    );

    commands.find((command) => command.id === "help")?.action();
    expect(help).toHaveBeenCalledOnce();
  });

  it("surfaces forwarding in the palette when a message can be forwarded", () => {
    const forward = vi.fn();
    const commands = buildShortcutPaletteCommands({ forward }, i18n);

    expect(commands).toHaveLength(1);
    expect(commands.at(0)).toMatchObject({
      id: "forward",
      label: "Forward",
      section: "actions",
      shortcut: "F",
    });

    commands.at(0)?.action();
    expect(forward).toHaveBeenCalledOnce();
  });
});

function buildEntry(overrides: Partial<ShortcutEntry>): ShortcutEntry {
  return {
    id: "test",
    keys: ["t"],
    scope: "mail",
    group: "Conversations",
    label: msg`Test`,
    ...overrides,
  };
}
