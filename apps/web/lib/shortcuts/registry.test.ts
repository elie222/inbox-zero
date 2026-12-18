// @vitest-environment jsdom

import { setupI18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertNoShortcutConflicts,
  buildShortcutPaletteCommands,
  createSequencePrefixTracker,
  findShortcutConflicts,
  formatShortcutAlternates,
  formatShortcutKeys,
  getShortcut,
  getShortcutBindings,
  getShortcutKeyLabels,
  getShortcutGroups,
  isOnShortcutSurface,
  isTypingTarget,
  matchesTypedKey,
  MAIL_SHORTCUT_SCOPES,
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

  it("keeps ! and Cmd+U as the keys that lead to the block and unsubscribe choices", () => {
    // Block sender, Block domain and Blocked Senders are Command K only, as
    // in Superhuman; ! and Cmd+U open their follow-up choices.
    expect(getShortcut("markSpam")).toMatchObject({
      keys: ["shift+!", "!"],
      scope: "mail",
    });
    expect(getShortcut("unsubscribe")).toMatchObject({
      keys: ["mod+u"],
      scope: "mail",
    });
    expect(i18n._(getShortcut("markSpam").label)).toBe("Mark spam");
  });

  it("lists the Send later picker's S and C keys in help without binding them", () => {
    const composeIds = getShortcutGroups(["global", "mail"])
      .find(({ group }) => group === "Compose")
      ?.shortcuts.map((entry) => entry.id);
    expect(composeIds).toContain("sendLaterSmartSend");
    expect(composeIds).toContain("sendLaterCancelOnReply");
    expect(formatShortcutKeys(getShortcut("sendLaterSmartSend"))).toBe("S");
    expect(formatShortcutKeys(getShortcut("sendLaterCancelOnReply"))).toBe("C");
    expect(getShortcut("sendLaterSmartSend").displayOnly).toBe(true);
    expect(getShortcut("sendLaterCancelOnReply").displayOnly).toBe(true);
    expect(getShortcut("sendLaterSmartSend").palette).toBeUndefined();
  });

  it("never counts a display-only entry as a conflict", () => {
    const bound: ShortcutEntry = {
      id: "bound",
      keys: ["c"],
      scope: "global",
      group: "Compose",
      label: msg`Bound`,
    };
    const shown: ShortcutEntry = {
      id: "shown",
      keys: ["c"],
      scope: "mail",
      group: "Compose",
      label: msg`Shown`,
      displayOnly: true,
    };
    expect(findShortcutConflicts([bound, shown])).toEqual([]);
    expect(
      findShortcutConflicts([bound, { ...shown, displayOnly: false }]),
    ).toHaveLength(1);
  });

  it("lists every shortcut in exactly one desktop help group", () => {
    const grouped = getShortcutGroups(MAIL_SHORTCUT_SCOPES, {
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
    expect(formatShortcutKeys(getShortcut("selectAllFromHere"))).toBe("⌘A");
    expect(formatShortcutKeys(getShortcut("selectAll"))).toBe("⌘⇧A");
    expect(formatShortcutKeys(getShortcut("send"))).toBe("⌘↵");
    expect(formatShortcutKeys(getShortcut("sendAndMarkDone"))).toBe("⌘⇧↵");
    expect(formatShortcutKeys(getShortcut("sendLater"))).toBe("⌘⇧L");
    expect(formatShortcutKeys(getShortcut("remindMe"))).toBe("⌘⇧H");
    expect(formatShortcutKeys(getShortcut("attachFiles"))).toBe("⌘⇧U");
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
    ["goToMuted", "G M"],
    ["toggleMute", "⇧M"],
    ["archive", "E"],
    ["markNotDone", "⇧E"],
    ["snooze", "H"],
    ["unsubscribe", "⌘U"],
    ["removeLabel", "Y"],
    ["removeAllLabels", "⇧Y"],
    ["expandMessage", "O"],
    ["expandAllMessages", "⇧O"],
    ["nextMessage", "N"],
    ["previousMessage", "P / ⇧N"],
    ["toggleAutoSummarize", "I"],
    ["openLinksAndAttachments", "⌘O"],
    ["print", "⌘P"],
    ["showFolders", "←"],
    ["hideFolders", "→ / Esc"],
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
    ["snippetInline", ";"],
    ["insertEmoji", ":"],
    ["strikethrough", "⌘⇧X"],
    ["numberedList", "⌘⇧7"],
    ["bulletedList", "⌘⇧8"],
    ["quote", "⌘⇧9"],
    ["indent", "⌘]"],
    ["outdent", "⌘["],
    ["textColor", "⌘O"],
    ["switchToDraft", "⌘D"],
    ["popOutDraft", "⌘⇧P"],
    ["copyPageLink", "⌃/"],
    ["selectAllFromHere", "⌘A"],
    ["selectAll", "⌘⇧A"],
    ["filterNoReplyOrPopOutReply", "⇧R"],
    ["replyAllPopOut", "⇧↵"],
    ["forwardPopOut", "⇧F"],
    ["popOutDraftAndSearch", "⌘/"],
    ["attachFiles", "⌘⇧U"],
    ["shareAvailability", "⌘⇧A"],
    ["toggleCalendar", "0"],
    ["createEvent", "B"],
    ["calendarToday", "T"],
    ["calendarNext", "N / ="],
    ["calendarPrevious", "P / -"],
    ["calendarWeekView", "0 / 2"],
    ["calendarBack", "Esc"],
    ["writeWithAi", "⌘J"],
    ["writeWithAiReply", "⌘J"],
    ["nextInstantReply", "Tab"],
    ["previousInstantReply", "⇧Tab"],
    ["nextLinkOrDate", "Tab"],
    ["previousLinkOrDate", "⇧Tab"],
  ] as const)("binds %s to Superhuman's %s", (id, keys) => {
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue("Macintosh");
    expect(formatShortcutKeys(getShortcut(id))).toBe(keys);
  });

  it("keeps mute apart from comments and the composer's body key", () => {
    const owners = (key: string) =>
      SHORTCUTS.filter((entry) => entry.keys.includes(key)).map(
        (entry) => entry.id,
      );
    expect(owners("shift+m")).toEqual(["toggleMute"]);
    expect(owners("g>m")).toEqual(["goToMuted"]);
    expect(owners("m")).toEqual(["openTeamComments"]);
    expect(owners("mod+shift+m")).toEqual(["focusBody"]);
    expect(getShortcut("toggleMute")).toMatchObject({
      scope: "mail",
      group: "Conversations",
    });
    expect(getShortcut("goToMuted")).toMatchObject({
      scope: "mail",
      group: "Navigation",
    });
  });

  it("gives No Reply and pop-out reply one Shift+R entry, as Superhuman does", () => {
    const owners = SHORTCUTS.filter((entry) => entry.keys.includes("shift+r"));
    expect(owners.map((entry) => entry.id)).toEqual([
      "filterNoReplyOrPopOutReply",
    ]);
    expect(getShortcut("filterNoReplyOrPopOutReply").group).toBe("Filters");
  });

  it("files the pop-out keys with the other pop-out compose keys", () => {
    for (const id of [
      "composePopOut",
      "replyAllPopOut",
      "forwardPopOut",
      "popOutDraftAndSearch",
    ] as const) {
      expect(getShortcut(id).group).toBe("Compose");
    }
  });

  // On Windows and Linux `mod` is Ctrl, so mod+/ would take Ctrl+/ away from
  // copying the page link.
  it("binds pop out and search to the Command key only, never Ctrl", () => {
    const entry = getShortcut("popOutDraftAndSearch");
    expect(entry.keys).toEqual(["meta+/", "meta+shift+/"]);
    expect(entry.allowWhileTyping).toBe(true);
    expect(entry.capture).toBe(true);
    expect(getShortcut("copyPageLink").keys).toEqual(["ctrl+/"]);
    const slashOwners = SHORTCUTS.filter((item) =>
      item.keys.some((key) => /^(ctrl|mod)\+\/$/.test(key)),
    );
    expect(slashOwners.map((item) => item.id)).toEqual(["copyPageLink"]);
  });

  it("keeps Inbox Zero's own features off Superhuman's keys", () => {
    expect(formatShortcutKeys(getShortcut("toggleAutoArchive"))).toBe("⇧A");
    expect(formatShortcutKeys(getShortcut("copyEmail"))).toBe("⇧D");
  });

  it("moves the assistant to G J so ⌘J writes with AI", () => {
    expect(formatShortcutKeys(getShortcut("toggleAssistant"))).toBe("G J");
    expect(getShortcut("toggleAssistant").allowWhileTyping).toBeUndefined();
    const writeWithAi = getShortcut("writeWithAi");
    expect(writeWithAi.keys).toEqual(["mod+j"]);
    expect(writeWithAi.allowWhileTyping).toBe(true);
    expect(writeWithAi.capture).toBe(true);
    expect(writeWithAi.group).toBe("Compose");
  });

  it("shares ⌘J only between Write with AI in a draft and on a conversation", () => {
    const owners = SHORTCUTS.filter((entry) => entry.keys.includes("mod+j"));
    expect(owners.map((entry) => entry.id)).toEqual([
      "writeWithAi",
      "writeWithAiReply",
    ]);
    const reply = getShortcut("writeWithAiReply");
    expect(reply.allowWhileTyping).toBe(true);
    expect(reply.capture).toBe(true);
    expect(reply.sharesKeyWith).toEqual(["writeWithAi"]);
    expect(getShortcut("writeWithAi").sharesKeyWith).toEqual([
      "writeWithAiReply",
    ]);
    expect(findShortcutConflicts(SHORTCUTS)).toEqual([]);
  });

  it("lets Tab be shared only by the split, suggestion and link cycles", () => {
    const tabOwners = SHORTCUTS.filter((entry) => entry.keys.includes("tab"));
    expect(tabOwners.map((entry) => entry.id)).toEqual([
      "nextSplit",
      "nextInstantReply",
      "nextLinkOrDate",
    ]);
    const shiftTabOwners = SHORTCUTS.filter((entry) =>
      entry.keys.includes("shift+tab"),
    );
    expect(shiftTabOwners.map((entry) => entry.id)).toEqual([
      "previousSplit",
      "previousInstantReply",
      "previousLinkOrDate",
    ]);
  });

  it("lists the new reader keys in the Messages help group", () => {
    const messages =
      getShortcutGroups(["global", "mail"])
        .find(({ group }) => group === "Messages")
        ?.shortcuts.map((entry) => entry.id) ?? [];
    expect(messages).toEqual(
      expect.arrayContaining([
        "nextInstantReply",
        "previousInstantReply",
        "nextLinkOrDate",
        "previousLinkOrDate",
      ]),
    );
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

  it("keeps Attach off Cmd+Shift+A, which Share Availability owns in a draft", () => {
    expect(getShortcut("attachFiles").keys).toEqual(["mod+shift+u"]);
    expect(getShortcut("shareAvailability")).toMatchObject({
      keys: ["mod+shift+a"],
      scope: "compose",
      capture: true,
      allowWhileTyping: true,
    });
  });

  it("gives the calendar panel its own scope for N, P, T and Escape", () => {
    for (const id of [
      "calendarToday",
      "calendarNext",
      "calendarPrevious",
      "calendarWeekView",
      "calendarBack",
    ] as const)
      expect(getShortcut(id).scope).toBe("calendar");
    expect(getShortcut("toggleCalendar").scope).toBe("mail");
    expect(getShortcut("createEvent").scope).toBe("mail");
  });

  it("lists the calendar keys in a Calendar help group", () => {
    const calendar = getShortcutGroups(MAIL_SHORTCUT_SCOPES).find(
      ({ group }) => group === "Calendar",
    );
    expect(calendar?.shortcuts.map((entry) => entry.id)).toEqual([
      "toggleCalendar",
      "createEvent",
      "calendarToday",
      "calendarNext",
      "calendarPrevious",
      "calendarWeekView",
      "calendarBack",
    ]);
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

describe("international keyboard alternates", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["removeLabelNext", "⇧Q"],
    ["removeLabelPrevious", "⇧W"],
    ["search", "⇧G"],
    ["delete", "⇧X"],
    ["markSpam", "⇧B"],
    ["help", "⇧Z"],
    ["goToSnippets", "G N"],
    ["goToSpam", "G P"],
    ["goToTrash", "G B"],
  ] as const)("shows %s's alternate as %s", (id, alternate) => {
    expect(formatShortcutAlternates(getShortcut(id))).toBe(alternate);
  });

  it("names the snippet key after the user's own layout", () => {
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue("Macintosh");
    const insertSnippet = getShortcut("insertSnippet");

    // German layout map.
    expect(
      formatShortcutAlternates(insertSnippet, new Map([["Semicolon", "ö"]])),
    ).toBe("⌘Ö");
    // Norwegian layout map.
    expect(
      formatShortcutAlternates(insertSnippet, new Map([["Semicolon", "ø"]])),
    ).toBe("⌘Ø");
  });

  it("leaves the snippet alternate out where its key types ASCII", () => {
    const insertSnippet = getShortcut("insertSnippet");

    // US layout: the key types ";", the primary key itself.
    expect(
      formatShortcutAlternates(insertSnippet, new Map([["Semicolon", ";"]])),
    ).toBeNull();
    // French AZERTY: the key types "m", and ⌘M is not the snippet key.
    expect(
      formatShortcutAlternates(insertSnippet, new Map([["Semicolon", "m"]])),
    ).toBeNull();
    // A layout map that does not know the key.
    expect(formatShortcutAlternates(insertSnippet, new Map())).toBeNull();
  });

  it("guesses the snippet alternate from the language without a layout map", () => {
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue("Macintosh");
    const insertSnippet = getShortcut("insertSnippet");

    expect(formatShortcutAlternates(insertSnippet, undefined, "de-DE")).toBe(
      "⌘Ö",
    );
    expect(formatShortcutAlternates(insertSnippet, undefined, "sv")).toBe("⌘Ö");
    expect(formatShortcutAlternates(insertSnippet, undefined, "nb-NO")).toBe(
      "⌘Ø",
    );
    expect(formatShortcutAlternates(insertSnippet, undefined, "da")).toBe("⌘Æ");
    expect(
      formatShortcutAlternates(insertSnippet, undefined, "en-US"),
    ).toBeNull();
    expect(
      formatShortcutAlternates(insertSnippet, undefined, "fr-FR"),
    ).toBeNull();
    expect(formatShortcutAlternates(insertSnippet, undefined, "")).toBeNull();
  });

  it("matches the snippet alternate exactly where the dialog shows it", () => {
    // German, US and French layouts.
    for (const typed of ["ö", ";", "m"]) {
      const fires = matchesTypedKey(
        { key: typed, code: "Semicolon" },
        "mod+semicolon",
      );
      const shown =
        formatShortcutAlternates(
          getShortcut("insertSnippet"),
          new Map([["Semicolon", typed]]),
        ) !== null;
      expect(shown).toBe(fires);
    }
  });

  it("has no alternate for keys every layout types alike", () => {
    expect(formatShortcutAlternates(getShortcut("archive"))).toBeNull();
  });

  it("gives every key on [ ] ; / # ! ? an alternate", () => {
    const awkward = SHORTCUTS.filter(
      (entry) =>
        entry.keys.some((key) => /(^|[+>])[[\];/#!?]$/.test(key)) &&
        // The desktop app's menu owns ⌘[ and ⌘]; Ctrl+/ gains Shift+7 from
        // the layout variants. The message editor matches its own keys.
        !entry.desktopOnly &&
        !entry.inEditor &&
        entry.id !== "copyPageLink",
    );

    expect(awkward.length).toBeGreaterThan(5);
    for (const entry of awkward) {
      // A key listed with its shifted form already reaches layouts that type
      // the symbol with Shift (Cmd+/ is Shift+7 on a German Mac).
      const listsShifted = entry.keys.some((key) =>
        /shift\+[[\];/#!?]$/.test(key),
      );
      expect(
        entry.alternates?.length ?? (listsShifted ? 1 : 0),
        entry.id,
      ).toBeGreaterThan(0);
    }
  });

  it("binds symbols with the modifiers other layouts type them with", () => {
    expect(getShortcutBindings(getShortcut("search"))).toEqual([
      "/",
      "shift+/",
      "alt+/",
      "alt+shift+/",
      "ctrl+alt+/",
      "ctrl+alt+shift+/",
      "shift+g",
    ]);
    // German ⌘⇧, reports ⌘⇧;, which is Discard draft, so the snippet key
    // gains no Shift form and German keyboards use ⌘Ö.
    expect(getShortcutBindings(getShortcut("insertSnippet"))).toEqual([
      "mod+;",
      "mod+semicolon",
    ]);
    expect(getShortcutBindings(getShortcut("discardDraft"))).toContain(
      "mod+shift+;",
    );
    expect(getShortcutBindings(getShortcut("copyPageLink"))).toEqual([
      "ctrl+/",
      "ctrl+shift+/",
    ]);
    expect(getShortcutBindings(getShortcut("archive"))).toEqual(["e"]);
    expect(getShortcutBindings(getShortcut("goToSnippets"))).toEqual([
      "g>;",
      "g>n",
    ]);
  });

  it("flags an alternate that takes another shortcut's key", () => {
    expect(
      findShortcutConflicts([
        buildEntry({ id: "archive", keys: ["e"] }),
        buildEntry({ id: "search", keys: ["/"], alternates: ["e"] }),
      ]),
    ).toEqual([{ key: "e", ids: ["archive", "search"] }]);
  });

  it.each([
    // QWERTZ: the Z key sits where QWERTY has Y.
    [{ key: "z", code: "KeyY" }, "y", false],
    [{ key: "z", code: "KeyY" }, "z", true],
    [{ key: "E", code: "KeyE" }, "shift+e", true],
    // A layout without Latin letters still goes by position.
    [{ key: "у", code: "KeyE" }, "e", true],
    [{ key: "Dead", code: "BracketLeft" }, "[", true],
    // ⌘ and Ctrl combinations go by position.
    [{ key: "&", code: "Digit1" }, "mod+1", true],
    [{ key: "ö", code: "Semicolon" }, "mod+semicolon", true],
    [{ key: ";", code: "Semicolon" }, "mod+semicolon", false],
    [{ key: "m", code: "Semicolon" }, "mod+semicolon", false],
    [{ key: "a", code: "KeyA" }, "g>a", true],
    [{ key: "Enter", code: "Enter" }, "mod+enter", true],
  ])("matches %o against %s: %s", (event, hotkey, expected) => {
    expect(matchesTypedKey(event, hotkey)).toBe(expected);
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

  it("lets focus scopes reuse a mail key but never a global one", () => {
    const entry = (
      id: string,
      scope: ShortcutEntry["scope"],
      key: string,
    ): ShortcutEntry => ({
      id,
      keys: [key],
      scope,
      group: "Navigation",
      label: msg`Test`,
    });

    expect(
      findShortcutConflicts([
        entry("nextMessage", "mail", "n"),
        entry("calendarNext", "calendar", "n"),
        entry("selectAllMail", "mail", "mod+shift+a"),
        entry("shareAvailability", "compose", "mod+shift+a"),
      ]),
    ).toEqual([]);
    expect(
      findShortcutConflicts([
        entry("compose", "global", "c"),
        entry("calendarC", "calendar", "c"),
      ]),
    ).toEqual([{ key: "c", ids: ["compose", "calendarC"] }]);
  });

  it("lets two sequences share a prefix", () => {
    const conflicts = findShortcutConflicts([
      buildEntry({ id: "backToApp", keys: ["g>a"] }),
      buildEntry({ id: "goToInbox", keys: ["g>i"] }),
    ]);

    expect(conflicts).toEqual([]);
  });

  it("lets a composer key share a key with the mail list", () => {
    const conflicts = findShortcutConflicts([
      buildEntry({ id: "selectAll", keys: ["mod+shift+a"] }),
      buildEntry({
        id: "attachFiles",
        keys: ["mod+shift+a"],
        surface: "composer",
      }),
    ]);

    expect(conflicts).toEqual([]);
  });

  it("flags two composer keys owning the same key", () => {
    const conflicts = findShortcutConflicts([
      buildEntry({ id: "attach", keys: ["mod+shift+a"], surface: "composer" }),
      buildEntry({ id: "share", keys: ["mod+shift+a"], surface: "composer" }),
    ]);

    expect(conflicts).toEqual([
      { key: "mod+shift+a", ids: ["attach", "share"] },
    ]);
  });

  it("flags a global key colliding with a composer key", () => {
    const conflicts = findShortcutConflicts([
      buildEntry({ id: "palette", keys: ["mod+k"], scope: "global" }),
      buildEntry({ id: "link", keys: ["mod+k"], surface: "composer" }),
    ]);

    expect(conflicts).toHaveLength(1);
  });

  it("keeps the mail list's select all apart from the composer's ⌘⇧A", () => {
    const owners = SHORTCUTS.filter((entry) =>
      entry.keys.includes("mod+shift+a"),
    );

    expect(owners.map((entry) => entry.id)).toContain("selectAll");
    // The draft's ⌘⇧A (Share Availability) lives in the compose focus scope.
    expect(
      owners
        .filter((entry) => entry.id !== "selectAll")
        .every(
          (entry) => entry.surface === "composer" || entry.scope === "compose",
        ),
    ).toBe(true);
    expect(getShortcut("selectAll").surface).toBeUndefined();
    expect(getShortcut("selectAllFromHere").keys).toEqual(["mod+a"]);
  });

  it("lets entries that declare a shared key own it together", () => {
    expect(
      findShortcutConflicts([
        buildEntry({ id: "nextSplit", keys: ["tab"] }),
        buildEntry({
          id: "nextLink",
          keys: ["tab"],
          sharesKeyWith: ["nextSplit"],
        }),
      ]),
    ).toEqual([]);
  });

  it("still flags a third entry that did not declare the shared key", () => {
    const conflicts = findShortcutConflicts([
      buildEntry({ id: "nextSplit", keys: ["tab"] }),
      buildEntry({
        id: "nextLink",
        keys: ["tab"],
        sharesKeyWith: ["nextSplit"],
      }),
      buildEntry({ id: "indent", keys: ["tab"] }),
    ]);
    expect(conflicts).toEqual([
      { key: "tab", ids: ["nextSplit", "nextLink", "indent"] },
    ]);
  });

  it("never lets a shared key swallow a sequence prefix", () => {
    const conflicts = findShortcutConflicts([
      buildEntry({ id: "goToJ", keys: ["g>j"] }),
      buildEntry({ id: "plainG", keys: ["g"], sharesKeyWith: ["goToJ"] }),
    ]);
    expect(conflicts).toEqual([{ key: "g", ids: ["goToJ", "plainG"] }]);
  });

  it("names Cmd+Shift+I after Superhuman's Instant Intro", () => {
    expect(i18n._(getShortcut("moveToBcc").label)).toBe("Instant Intro");
  });

  it("lets an editor key share a key that stays inert while typing", () => {
    expect(
      findShortcutConflicts([
        buildEntry({ id: "goBack", keys: ["mod+["] }),
        buildEntry({ id: "outdent", keys: ["mod+["], inEditor: true }),
        buildEntry({ id: "openLinks", keys: ["mod+o"] }),
        buildEntry({ id: "textColor", keys: ["mod+o"], inEditor: true }),
      ]),
    ).toEqual([]);
  });

  it("flags an editor key colliding with a key that fires while typing", () => {
    expect(
      findShortcutConflicts([
        buildEntry({ id: "focusTo", keys: ["mod+o"], allowWhileTyping: true }),
        buildEntry({ id: "textColor", keys: ["mod+o"], inEditor: true }),
      ]),
    ).toEqual([{ key: "mod+o", ids: ["focusTo", "textColor"] }]);
    expect(
      findShortcutConflicts([
        buildEntry({ id: "quote", keys: ["mod+shift+9"], inEditor: true }),
        buildEntry({ id: "other", keys: ["mod+shift+9"], inEditor: true }),
      ]),
    ).toHaveLength(1);
  });

  it("lists the editor's formatting keys in the Compose help group", () => {
    const compose = getShortcutGroups(["global", "mail"])
      .find(({ group }) => group === "Compose")
      ?.shortcuts.map((entry) => entry.id);
    expect(compose).toEqual(
      expect.arrayContaining([
        "snippetInline",
        "insertEmoji",
        "strikethrough",
        "numberedList",
        "bulletedList",
        "quote",
        "indent",
        "outdent",
        "textColor",
      ]),
    );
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

describe("isOnShortcutSurface", () => {
  it("lets list keys act anywhere", () => {
    expect(isOnShortcutSurface(getShortcut("selectAll"), document.body)).toBe(
      true,
    );
  });

  it("only lets composer keys act inside a compose form", () => {
    const form = document.createElement("form");
    const input = document.createElement("input");
    form.append(input);
    document.body.append(form);
    const row = document.createElement("div");
    document.body.append(row);

    expect(isOnShortcutSurface(getShortcut("attachFiles"), input)).toBe(true);
    expect(isOnShortcutSurface(getShortcut("attachFiles"), row)).toBe(false);
    expect(isOnShortcutSurface(getShortcut("attachFiles"), null)).toBe(false);

    form.remove();
    row.remove();
  });

  it("accepts a composer's shortcut owner outside the form", () => {
    const owner = document.createElement("div");
    owner.setAttribute("data-compose-shortcut-owner", "draft-1");
    const button = document.createElement("button");
    owner.append(button);
    document.body.append(owner);

    expect(isOnShortcutSurface(getShortcut("send"), button)).toBe(true);

    owner.remove();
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

  it("documents Tab as the Remind me mode switch without binding it", () => {
    const entry = getShortcut("toggleRemindMode");

    // Tab already cycles splits on the list; the toggle lives inside ⌘K.
    expect(entry.keys).toEqual([]);
    expect(formatShortcutKeys(entry)).toBe("Tab");
    expect(entry.group).toBe("Conversations");
    expect(entry.scope).toBe("mail");
    expect(getShortcut("nextSplit").keys).toEqual(["tab"]);
    expect(findShortcutConflicts(SHORTCUTS)).toEqual([]);
    expect(buildShortcutPaletteCommands({}, i18n)).not.toContainEqual(
      expect.objectContaining({ id: "toggleRemindMode" }),
    );
  });

  it("lists the Remind me mode switch in the help dialog next to Remind me", () => {
    const conversations = getShortcutGroups(["global", "mail"], {
      isDesktopApp: false,
    }).find(({ group }) => group === "Conversations");
    const ids = conversations?.shortcuts.map((entry) => entry.id) ?? [];

    expect(ids).toContain("toggleRemindMode");
    expect(ids.indexOf("toggleRemindMode")).toBe(ids.indexOf("snooze") + 1);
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
