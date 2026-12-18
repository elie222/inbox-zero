// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Suspense, startTransition } from "react";
import {
  MAIL_SHORTCUT_SCOPES,
  SHORTCUT_DECLINED,
  type ShortcutHandler,
  type ShortcutHandlers,
  type ShortcutScope,
} from "./registry";
import { ShortcutsProvider } from "./ShortcutsProvider";
import { useShortcuts } from "./useShortcuts";

const MAIL_SCOPES: ShortcutScope[] = ["global", "mail"];
const GLOBAL_SCOPES: ShortcutScope[] = ["global"];

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("useShortcuts", () => {
  it("keeps shortcuts on the visible state while a transition is suspended", async () => {
    const visibleHandler = vi.fn();
    const pendingHandler = vi.fn();
    const pending = new Promise<void>(() => {});
    const view = (handler: () => void, suspend: boolean) => (
      <ShortcutsProvider scopes={MAIL_SCOPES}>
        <Suspense fallback={<div>Loading next conversation</div>}>
          <SuspendingShortcuts
            handler={handler}
            pending={suspend ? pending : undefined}
          />
        </Suspense>
      </ShortcutsProvider>
    );
    const { rerender } = render(view(visibleHandler, false));
    await act(async () => {
      startTransition(() => rerender(view(pendingHandler, true)));
    });
    expect(screen.getByText("Visible conversation")).toBeTruthy();
    press({ key: "s", code: "KeyS" });
    expect(visibleHandler).toHaveBeenCalledOnce();
    expect(pendingHandler).not.toHaveBeenCalled();
  });

  it("runs the handler for a mail shortcut while the mail scope is active", () => {
    const archive = vi.fn();
    const snooze = vi.fn();
    renderShortcuts({ archive, snooze });

    press({ key: "e", code: "KeyE" });
    press({ key: "h", code: "KeyH" });

    expect(archive).toHaveBeenCalledOnce();
    expect(snooze).toHaveBeenCalledOnce();
  });

  it("never binds a display-only key, even when a handler is passed", () => {
    const smartSend = vi.fn();
    renderShortcuts({ sendLaterSmartSend: smartSend });

    press({ key: "s", code: "KeyS" });

    expect(smartSend).not.toHaveBeenCalled();
  });

  // Backspace is the key pressed most while writing; if focus slips out of
  // the editor it must not trash the conversation and the draft in it.
  it("deletes with # but not with Backspace", () => {
    const deleteThread = vi.fn();
    renderShortcuts({ delete: deleteThread });

    press({ key: "Backspace", code: "Backspace" });
    expect(deleteThread).not.toHaveBeenCalled();

    press({ key: "#", code: "Digit3", shiftKey: true });
    expect(deleteThread).toHaveBeenCalledOnce();
  });

  it("never binds keys the message editor handles itself", () => {
    const textColor = vi.fn();
    const outdent = vi.fn();
    renderShortcuts({ textColor, outdent });

    const colour = press({ key: "o", code: "KeyO", metaKey: true });
    press({ key: "[", code: "BracketLeft", metaKey: true });

    expect(textColor).not.toHaveBeenCalled();
    expect(outdent).not.toHaveBeenCalled();
    expect(colour.defaultPrevented).toBe(false);
  });

  it("runs the search shortcut for slash", () => {
    const search = vi.fn();
    renderShortcuts({ search });

    const event = press({ key: "/", code: "Slash" });

    expect(search).toHaveBeenCalledOnce();
    expect(event.defaultPrevented).toBe(true);
  });

  it("leaves slash to the field while the user is typing", () => {
    const search = vi.fn();
    renderShortcuts({ search });

    const event = press(
      { key: "/", code: "Slash" },
      screen.getByRole("textbox"),
    );

    expect(search).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it("leaves mail shortcuts inert outside the mail scope", () => {
    const archive = vi.fn();
    const commandPalette = vi.fn();
    renderShortcuts({ archive, commandPalette }, GLOBAL_SCOPES);

    press({ key: "e", code: "KeyE" });
    press({ key: "k", code: "KeyK", ctrlKey: true });

    expect(archive).not.toHaveBeenCalled();
    expect(commandPalette).toHaveBeenCalledOnce();
  });

  it("stays quiet while the user is typing", () => {
    const archive = vi.fn();
    const send = vi.fn();
    renderShortcuts({ archive, send });

    press({ key: "e", code: "KeyE" }, screen.getByRole("textbox"));

    expect(archive).not.toHaveBeenCalled();

    // ⌘/ctrl combos are the exception: sending happens from the composer
    press(
      { key: "Enter", code: "Enter", ctrlKey: true },
      screen.getByRole("textbox"),
    );

    expect(send).toHaveBeenCalledOnce();
  });

  it("runs modified account shortcuts while the user is typing", () => {
    const switchAccount = vi.fn();
    const switchAllAccounts = vi.fn();
    renderShortcuts(
      { switchAccount, switchAllAccounts },
      MAIL_SCOPES,
      false,
      true,
    );
    const textbox = screen.getByRole("textbox");

    const accountEvent = press(
      { key: "2", code: "Digit2", ctrlKey: true },
      textbox,
    );
    const allAccountsEvent = press(
      { key: "0", code: "Digit0", ctrlKey: true },
      textbox,
    );

    expect(switchAccount).toHaveBeenCalledWith(accountEvent);
    expect(switchAllAccounts).toHaveBeenCalledWith(allAccountsEvent);
    expect(accountEvent.defaultPrevented).toBe(true);
    expect(allAccountsEvent.defaultPrevented).toBe(true);
  });

  it("leaves desktop account shortcuts inert in the web app", () => {
    const switchAccount = vi.fn();
    renderShortcuts({ switchAccount });

    const event = press({ key: "1", code: "Digit1", ctrlKey: true });

    expect(switchAccount).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it("runs compose modifier shortcuts while the user is typing", () => {
    const sendAndMarkDone = vi.fn();
    const sendLater = vi.fn();
    const remindMe = vi.fn();
    const attachFiles = vi.fn();
    const discardDraft = vi.fn();
    renderShortcuts({
      sendAndMarkDone,
      sendLater,
      remindMe,
      attachFiles,
      discardDraft,
    });
    const textbox = screen.getByRole("textbox");

    press(
      { key: "Enter", code: "Enter", ctrlKey: true, shiftKey: true },
      textbox,
    );
    press({ key: "l", code: "KeyL", ctrlKey: true, shiftKey: true }, textbox);
    press({ key: "h", code: "KeyH", ctrlKey: true, shiftKey: true }, textbox);
    press({ key: "u", code: "KeyU", ctrlKey: true, shiftKey: true }, textbox);
    press({ key: "<", code: "Comma", ctrlKey: true, shiftKey: true }, textbox);

    expect(sendAndMarkDone).toHaveBeenCalledOnce();
    expect(sendLater).toHaveBeenCalledOnce();
    expect(remindMe).toHaveBeenCalledOnce();
    expect(attachFiles).toHaveBeenCalledOnce();
    expect(discardDraft).toHaveBeenCalledOnce();
  });

  it("leaves ⌘⇧A to the list's select all outside the composer", () => {
    // In a draft ⌘⇧A is Share Availability (the compose focus scope).
    const shareAvailability = vi.fn();
    const selectAll = vi.fn();
    render(
      <ShortcutsProvider scopes={MAIL_SHORTCUT_SCOPES}>
        <Bindings handlers={{ shareAvailability }} isDesktopApp={false} />
        <Bindings handlers={{ selectAll }} isDesktopApp={false} />
        <form data-shortcut-zone="compose">
          <textarea />
        </form>
        <button type="button">List row</button>
      </ShortcutsProvider>,
    );

    const listEvent = press(
      { key: "a", code: "KeyA", ctrlKey: true, shiftKey: true },
      screen.getByRole("button", { name: "List row" }),
    );
    expect(selectAll).toHaveBeenCalledOnce();
    expect(shareAvailability).not.toHaveBeenCalled();
    expect(listEvent.defaultPrevented).toBe(true);

    press(
      { key: "a", code: "KeyA", ctrlKey: true, shiftKey: true },
      screen.getByRole("textbox"),
    );
    expect(shareAvailability).toHaveBeenCalledOnce();
    expect(selectAll).toHaveBeenCalledOnce();
  });

  it("leaves Mod-K to an email editor's link control", () => {
    const commandPalette = vi.fn();
    renderShortcuts({ commandPalette }, MAIL_SCOPES, true);

    press(
      { key: "k", code: "KeyK", ctrlKey: true },
      screen.getByRole("textbox", { name: "Email message" }),
    );

    expect(commandPalette).not.toHaveBeenCalled();
  });

  it("cycles splits only from the list zone, leaving Tab to other controls", () => {
    const nextSplit = vi.fn();
    const previousSplit = vi.fn();
    renderShortcuts({ nextSplit, previousSplit });

    const zoneEvent = press(
      { key: "Tab", code: "Tab", shiftKey: true },
      screen.getByRole("button", { name: "List row" }),
    );
    const outsideTab = press(
      { key: "Tab", code: "Tab" },
      screen.getByRole("button", { name: "Send" }),
    );
    const outsideShiftTab = press(
      { key: "Tab", code: "Tab", shiftKey: true },
      screen.getByRole("button", { name: "Send" }),
    );

    expect(previousSplit).toHaveBeenCalledOnce();
    expect(zoneEvent.defaultPrevented).toBe(true);
    expect(nextSplit).not.toHaveBeenCalled();
    expect(outsideTab.defaultPrevented).toBe(false);
    expect(outsideShiftTab.defaultPrevented).toBe(false);
  });

  it("dispatches Shift-Tab to previousSplit and Tab to nextSplit", () => {
    const nextSplit = vi.fn();
    const previousSplit = vi.fn();
    renderShortcuts({ nextSplit, previousSplit });

    const backEvent = press({ key: "Tab", code: "Tab", shiftKey: true });
    expect(previousSplit).toHaveBeenCalledOnce();
    expect(nextSplit).not.toHaveBeenCalled();
    expect(backEvent.defaultPrevented).toBe(true);

    press({ key: "Tab", code: "Tab" });
    expect(nextSplit).toHaveBeenCalledOnce();
    expect(previousSplit).toHaveBeenCalledOnce();
  });

  describe("Tab in an open conversation", () => {
    function renderReader(handlers: ShortcutHandlers) {
      return render(
        <ShortcutsProvider scopes={MAIL_SCOPES}>
          <Bindings handlers={handlers} isDesktopApp={false} />
          <div data-split-cycle-zone>
            <button type="button">List row</button>
          </div>
          <div data-mail-reader="">
            <ul>
              <li data-thread-message-id="m1" tabIndex={-1}>
                Message
                <iframe title="Email content preview" />
              </li>
            </ul>
            <button type="button">Reader toolbar</button>
          </div>
        </ShortcutsProvider>,
      );
    }

    it("cycles splits from the list and suggestions from the reader", () => {
      const nextSplit = vi.fn();
      const nextInstantReply = vi.fn();
      const nextLinkOrDate = vi.fn();
      renderReader({ nextSplit, nextInstantReply, nextLinkOrDate });

      press(
        { key: "Tab", code: "Tab" },
        screen.getByRole("button", { name: "List row" }),
      );
      const readerEvent = press(
        { key: "Tab", code: "Tab" },
        screen.getByText("Message"),
      );

      expect(nextSplit).toHaveBeenCalledOnce();
      expect(nextInstantReply).toHaveBeenCalledOnce();
      expect(nextLinkOrDate).not.toHaveBeenCalled();
      expect(readerEvent.defaultPrevented).toBe(true);
    });

    // Split layout: the list and an open conversation share the screen.
    it("cycles the open conversation with nothing focused beside the list", () => {
      const nextSplit = vi.fn();
      const previousSplit = vi.fn();
      const nextInstantReply = vi.fn();
      const previousLinkOrDate = vi.fn();
      renderReader({
        nextSplit,
        previousSplit,
        nextInstantReply,
        previousLinkOrDate,
      });

      const tabEvent = press({ key: "Tab", code: "Tab" });
      press({ key: "Tab", code: "Tab", shiftKey: true });

      expect(nextInstantReply).toHaveBeenCalledOnce();
      expect(previousLinkOrDate).toHaveBeenCalledOnce();
      expect(nextSplit).not.toHaveBeenCalled();
      expect(previousSplit).not.toHaveBeenCalled();
      expect(tabEvent.defaultPrevented).toBe(true);
    });

    it("still cycles splits from a list row while a conversation is open", () => {
      const nextSplit = vi.fn();
      const nextLinkOrDate = vi.fn();
      renderReader({ nextSplit, nextLinkOrDate });

      press(
        { key: "Tab", code: "Tab" },
        screen.getByRole("button", { name: "List row" }),
      );

      expect(nextSplit).toHaveBeenCalledOnce();
      expect(nextLinkOrDate).not.toHaveBeenCalled();
    });

    it("cycles splits with nothing focused when no conversation is open", () => {
      const nextSplit = vi.fn();
      const nextLinkOrDate = vi.fn();
      render(
        <ShortcutsProvider scopes={MAIL_SCOPES}>
          <Bindings
            handlers={{ nextSplit, nextLinkOrDate }}
            isDesktopApp={false}
          />
          <div data-split-cycle-zone>
            <button type="button">List row</button>
          </div>
        </ShortcutsProvider>,
      );

      press({ key: "Tab", code: "Tab" });

      expect(nextSplit).toHaveBeenCalledOnce();
      expect(nextLinkOrDate).not.toHaveBeenCalled();
    });

    it("cycles links with nothing focused once the list is hidden", () => {
      const nextLinkOrDate = vi.fn();
      const previousLinkOrDate = vi.fn();
      renderReader({ nextLinkOrDate, previousLinkOrDate });

      press({ key: "Tab", code: "Tab" });
      press(
        { key: "Tab", code: "Tab", shiftKey: true },
        screen.getByTitle("Email content preview"),
      );

      expect(nextLinkOrDate).toHaveBeenCalledOnce();
      expect(previousLinkOrDate).toHaveBeenCalledOnce();
    });

    it("leaves Tab on the reader's own buttons to the browser", () => {
      const nextLinkOrDate = vi.fn();
      renderReader({ nextLinkOrDate });

      const event = press(
        { key: "Tab", code: "Tab" },
        screen.getByRole("button", { name: "Reader toolbar" }),
      );

      expect(nextLinkOrDate).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(false);
    });
  });

  it("writes with AI on ⌘J even while typing, and opens Ask AI with G J", () => {
    const writeWithAi = vi.fn();
    const toggleAssistant = vi.fn();
    const next = vi.fn();
    renderShortcuts({ writeWithAi, toggleAssistant, next });

    const writeEvent = press(
      { key: "j", code: "KeyJ", ctrlKey: true },
      screen.getByRole("textbox"),
    );
    press({ key: "g", code: "KeyG" });
    press({ key: "j", code: "KeyJ" });

    expect(writeWithAi).toHaveBeenCalledOnce();
    expect(writeEvent.defaultPrevented).toBe(true);
    expect(toggleAssistant).toHaveBeenCalledOnce();
    expect(next).not.toHaveBeenCalled();
  });

  // The mail screen binds ⌘J for a reply as soon as a conversation opens, so
  // its capture listener is added before the composer's, which mounts later.
  it("leaves ⌘J inside a draft to the composer mounted after the mail screen", () => {
    const writeWithAiReply = vi.fn();
    const writeWithAi = vi.fn();
    render(
      <ShortcutsProvider scopes={MAIL_SCOPES}>
        <Bindings handlers={{ writeWithAiReply }} isDesktopApp={false} />
        <Bindings handlers={{ writeWithAi }} isDesktopApp={false} />
        <form data-compose-form="">
          <div
            aria-label="Draft body"
            contentEditable
            role="textbox"
            suppressContentEditableWarning
            tabIndex={0}
          />
        </form>
        <div data-compose-shortcut-owner="draft-1">
          <button type="button">Send later</button>
        </div>
      </ShortcutsProvider>,
    );

    const draftEvent = press(
      { key: "j", code: "KeyJ", ctrlKey: true },
      screen.getByRole("textbox", { name: "Draft body" }),
    );
    expect(writeWithAi).toHaveBeenCalledOnce();
    expect(writeWithAiReply).not.toHaveBeenCalled();
    expect(draftEvent.defaultPrevented).toBe(true);

    press(
      { key: "j", code: "KeyJ", ctrlKey: true },
      screen.getByRole("button", { name: "Send later" }),
    );
    expect(writeWithAi).toHaveBeenCalledTimes(2);
    expect(writeWithAiReply).not.toHaveBeenCalled();

    press({ key: "j", code: "KeyJ", ctrlKey: true });
    expect(writeWithAiReply).toHaveBeenCalledOnce();
    expect(writeWithAi).toHaveBeenCalledTimes(2);
  });

  // The mail screen re-adds its listener whenever its bound keys change (an
  // overlay opening and closing), so it can end up after the composer's.
  it("writes a reply with ⌘J when the composer's hook was mounted first", () => {
    const writeWithAiReply = vi.fn();
    const writeWithAi = vi.fn();
    render(
      <ShortcutsProvider scopes={MAIL_SCOPES}>
        <Bindings
          handlers={{ writeWithAi: forForm("draft-a", writeWithAi) }}
          isDesktopApp={false}
        />
        <Bindings handlers={{ writeWithAiReply }} isDesktopApp={false} />
        <form data-compose-form="" id="draft-a">
          <textarea aria-label="Draft A" />
        </form>
        <div data-mail-reader="">
          <button type="button">Message body</button>
        </div>
      </ShortcutsProvider>,
    );

    const replyEvent = press(
      { key: "j", code: "KeyJ", ctrlKey: true },
      screen.getByRole("button", { name: "Message body" }),
    );
    expect(writeWithAiReply).toHaveBeenCalledOnce();
    expect(writeWithAi).not.toHaveBeenCalled();
    expect(replyEvent.defaultPrevented).toBe(true);

    press(
      { key: "j", code: "KeyJ", ctrlKey: true },
      screen.getByRole("textbox", { name: "Draft A" }),
    );
    expect(writeWithAi).toHaveBeenCalledOnce();
    expect(writeWithAiReply).toHaveBeenCalledOnce();
  });

  it("gives each of two open drafts its own compose keys", () => {
    const writeA = vi.fn();
    const sendA = vi.fn();
    const writeB = vi.fn();
    const sendB = vi.fn();
    render(
      <ShortcutsProvider scopes={MAIL_SCOPES}>
        <Bindings
          handlers={{
            writeWithAi: forForm("draft-a", writeA),
            send: forForm("draft-a", sendA),
          }}
          isDesktopApp={false}
        />
        <Bindings
          handlers={{
            writeWithAi: forForm("draft-b", writeB),
            send: forForm("draft-b", sendB),
          }}
          isDesktopApp={false}
        />
        <form data-compose-form="" id="draft-a">
          <textarea aria-label="Draft A" />
        </form>
        <form data-compose-form="" id="draft-b">
          <textarea aria-label="Draft B" />
        </form>
      </ShortcutsProvider>,
    );

    const draftB = screen.getByRole("textbox", { name: "Draft B" });
    press({ key: "j", code: "KeyJ", ctrlKey: true }, draftB);
    const sendEvent = press(
      { key: "Enter", code: "Enter", ctrlKey: true },
      draftB,
    );
    expect(writeB).toHaveBeenCalledOnce();
    expect(sendB).toHaveBeenCalledOnce();
    expect(sendEvent.defaultPrevented).toBe(true);
    expect(writeA).not.toHaveBeenCalled();
    expect(sendA).not.toHaveBeenCalled();

    press(
      { key: "j", code: "KeyJ", ctrlKey: true },
      screen.getByRole("textbox", { name: "Draft A" }),
    );
    expect(writeA).toHaveBeenCalledOnce();
    expect(writeB).toHaveBeenCalledOnce();
  });

  it("leaves a press no hook takes unprevented", () => {
    render(
      <ShortcutsProvider scopes={MAIL_SCOPES}>
        <Bindings
          handlers={{ writeWithAi: forForm("draft-a", vi.fn()) }}
          isDesktopApp={false}
        />
        <form data-compose-form="" id="draft-a">
          <textarea aria-label="Draft A" />
        </form>
        <button type="button">Elsewhere</button>
      </ShortcutsProvider>,
    );

    const event = press(
      { key: "j", code: "KeyJ", ctrlKey: true },
      screen.getByRole("button", { name: "Elsewhere" }),
    );
    expect(event.defaultPrevented).toBe(false);
  });

  it("swallows the tail of a G sequence the screen leaves unbound", () => {
    const goToSnippets = vi.fn();
    const toggleAssistant = vi.fn();
    const deleteThread = vi.fn();
    const archive = vi.fn();
    const markSpam = vi.fn();
    // All accounts: the go-to keys are unbound, but G still starts a sequence.
    renderShortcuts({
      goToSnippets,
      toggleAssistant,
      delete: deleteThread,
      archive,
      markSpam,
    });

    for (const key of [
      { key: "#", code: "Digit3", shiftKey: true },
      { key: "e", code: "KeyE" },
      { key: "!", code: "Digit1", shiftKey: true },
    ]) {
      press({ key: "g", code: "KeyG" });
      press(key);
    }

    expect(deleteThread).not.toHaveBeenCalled();
    expect(archive).not.toHaveBeenCalled();
    expect(markSpam).not.toHaveBeenCalled();

    // The prefix is gone, so the next key acts on its own again.
    press({ key: "e", code: "KeyE" });
    expect(archive).toHaveBeenCalledOnce();
  });

  it("leaves dialog navigation keys to the browser", () => {
    const backToList = vi.fn();
    const open = vi.fn();
    const nextSplit = vi.fn();
    const previousSplit = vi.fn();
    const search = vi.fn();
    renderShortcuts({ backToList, nextSplit, open, previousSplit, search });

    const mailEvent = press({ key: "Tab", code: "Tab" });
    const dialogShiftTabEvent = press(
      { key: "Tab", code: "Tab", shiftKey: true },
      screen.getByRole("button", { name: "Dialog action" }),
    );
    const mailOpenEvent = press({ key: "Enter", code: "Enter" });
    const dialogTabEvent = press(
      { key: "Tab", code: "Tab" },
      screen.getByRole("button", { name: "Dialog action" }),
    );
    const dialogOpenEvent = press(
      { key: "Enter", code: "Enter" },
      screen.getByRole("button", { name: "Dialog action" }),
    );
    const dialogEscapeEvent = press(
      { key: "Escape", code: "Escape" },
      screen.getByRole("button", { name: "Dialog action" }),
    );
    const dialogSearchEvent = press(
      { key: "/", code: "Slash" },
      screen.getByRole("button", { name: "Dialog action" }),
    );

    expect(nextSplit).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledOnce();
    expect(backToList).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
    expect(mailEvent.defaultPrevented).toBe(true);
    expect(mailOpenEvent.defaultPrevented).toBe(true);
    expect(dialogTabEvent.defaultPrevented).toBe(false);
    expect(previousSplit).not.toHaveBeenCalled();
    expect(dialogShiftTabEvent.defaultPrevented).toBe(false);
    expect(dialogOpenEvent.defaultPrevented).toBe(false);
    expect(dialogEscapeEvent.defaultPrevented).toBe(false);
    expect(dialogSearchEvent.defaultPrevented).toBe(false);
  });

  it("ignores modified presses of a plain shortcut", () => {
    const archive = vi.fn();
    renderShortcuts({ archive });

    press({ key: "e", code: "KeyE", metaKey: true });

    expect(archive).not.toHaveBeenCalled();
  });

  it("does not navigate away when a popover has already handled Escape", () => {
    const backToList = vi.fn();
    renderShortcuts({ backToList });
    const event = new KeyboardEvent("keydown", {
      key: "Escape",
      code: "Escape",
      bubbles: true,
      cancelable: true,
    });
    event.preventDefault();
    fireEvent(screen.getByRole("textbox"), event);
    expect(backToList).not.toHaveBeenCalled();

    press({ key: "Escape", code: "Escape" }, screen.getByRole("textbox"));
    expect(backToList).toHaveBeenCalledOnce();
  });

  it("uses the reader action shortcuts", () => {
    const backToList = vi.fn();
    const toggleRead = vi.fn();
    const markSpam = vi.fn();
    const move = vi.fn();
    const openExternal = vi.fn();
    const toggleLayout = vi.fn();
    renderShortcuts({
      backToList,
      markSpam,
      toggleRead,
      move,
      openExternal,
      toggleLayout,
    });

    press({ key: "Escape", code: "Escape" }, screen.getByRole("textbox"));

    expect(backToList).toHaveBeenCalledOnce();

    press({ key: "u", code: "KeyU" });

    expect(backToList).toHaveBeenCalledOnce();
    expect(toggleRead).toHaveBeenCalledOnce();

    press({ key: "v", code: "KeyV" });

    expect(move).toHaveBeenCalledOnce();

    press({ key: "V", code: "KeyV", shiftKey: true });

    expect(move).toHaveBeenCalledOnce();
    expect(toggleLayout).toHaveBeenCalledOnce();

    press({ key: "!", code: "Digit1", shiftKey: true });

    expect(markSpam).toHaveBeenCalledOnce();

    press({ key: "g", code: "KeyG" });
    press({ key: "g", code: "KeyG" });

    expect(openExternal).toHaveBeenCalledOnce();
  });

  it("treats G then A as All Mail rather than reply all", () => {
    const goToAllMail = vi.fn();
    const replyAll = vi.fn();
    renderShortcuts({ goToAllMail, replyAll });

    press({ key: "g", code: "KeyG" });
    press({ key: "a", code: "KeyA" });

    expect(goToAllMail).toHaveBeenCalledOnce();
    expect(replyAll).not.toHaveBeenCalled();
  });

  // react-hotkeys-hook shares one sequence buffer per hook, which made every
  // sequence after the first unreachable once several were registered.
  it("runs each of several G sequences registered together", () => {
    const handlers = {
      goToInbox: vi.fn(),
      goToDrafts: vi.fn(),
      goToSent: vi.fn(),
      goToAllMail: vi.fn(),
      openExternal: vi.fn(),
      star: vi.fn(),
    };
    renderShortcuts(handlers);

    for (const [key, id] of [
      ["i", "goToInbox"],
      ["d", "goToDrafts"],
      ["t", "goToSent"],
      ["a", "goToAllMail"],
      ["g", "openExternal"],
    ] as const) {
      press({ key: "g", code: "KeyG" });
      expect(handlers[id]).not.toHaveBeenCalled();
      const event = press({ key, code: `Key${key.toUpperCase()}` });
      expect(handlers[id]).toHaveBeenCalledOnce();
      expect(event.defaultPrevented).toBe(true);
    }
    expect(handlers.star).not.toHaveBeenCalled();

    press({ key: "s", code: "KeyS" });
    expect(handlers.star).toHaveBeenCalledOnce();
  });

  // The mail screen binds keys from several components, each with its own
  // useShortcuts call. A key that finishes a G sequence in one hook must not
  // also run a single-key shortcut another hook binds (G then H is Reminders,
  // never Remind me; G then E is Done, never archive).
  it.each([
    ["sequence hook first", true],
    ["single-key hook first", false],
  ])("finishes a G sequence another hook's single key shares (%s)", (_, sequenceFirst) => {
    const goToReminders = vi.fn();
    const goToDone = vi.fn();
    const snooze = vi.fn();
    const archive = vi.fn();
    const sequences = (
      <Bindings handlers={{ goToReminders, goToDone }} isDesktopApp={false} />
    );
    const singles = (
      <Bindings handlers={{ snooze, archive }} isDesktopApp={false} />
    );
    render(
      <ShortcutsProvider scopes={MAIL_SCOPES}>
        {sequenceFirst ? sequences : singles}
        {sequenceFirst ? singles : sequences}
      </ShortcutsProvider>,
    );

    press({ key: "g", code: "KeyG" });
    press({ key: "h", code: "KeyH" });
    press({ key: "g", code: "KeyG" });
    press({ key: "e", code: "KeyE" });

    expect(goToReminders).toHaveBeenCalledOnce();
    expect(goToDone).toHaveBeenCalledOnce();
    expect(snooze).not.toHaveBeenCalled();
    expect(archive).not.toHaveBeenCalled();

    press({ key: "h", code: "KeyH" });
    expect(snooze).toHaveBeenCalledOnce();
  });

  it("drops a pending G when a key no shortcut binds comes next", () => {
    const goToAllMail = vi.fn();
    const replyAll = vi.fn();
    renderShortcuts({ goToAllMail, replyAll });

    press({ key: "g", code: "KeyG" });
    press({ key: "q", code: "KeyQ" });
    press({ key: "a", code: "KeyA" });

    expect(goToAllMail).not.toHaveBeenCalled();
    expect(replyAll).toHaveBeenCalledOnce();
  });

  it("does not finish a sequence with the key that started it", () => {
    const goToAllMail = vi.fn();
    const openExternal = vi.fn();
    render(
      <ShortcutsProvider scopes={MAIL_SCOPES}>
        <Bindings handlers={{ goToAllMail }} isDesktopApp={false} />
        <Bindings handlers={{ openExternal }} isDesktopApp={false} />
      </ShortcutsProvider>,
    );

    press({ key: "g", code: "KeyG" });
    expect(openExternal).not.toHaveBeenCalled();

    press({ key: "g", code: "KeyG" });
    expect(openExternal).toHaveBeenCalledOnce();

    press({ key: "g", code: "KeyG" });
    press({ key: "a", code: "KeyA" });
    expect(goToAllMail).toHaveBeenCalledOnce();
    expect(openExternal).toHaveBeenCalledOnce();
  });

  it("drops a pending G when Shift+G comes next", () => {
    const goToAllMail = vi.fn();
    const openExternal = vi.fn();
    const replyAll = vi.fn();
    renderShortcuts({ goToAllMail, openExternal, replyAll });

    press({ key: "g", code: "KeyG" });
    press({ key: "G", code: "KeyG", shiftKey: true });
    press({ key: "a", code: "KeyA" });

    expect(goToAllMail).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
    expect(replyAll).toHaveBeenCalledOnce();
  });

  it("drops a pending G when the screen that started it unmounts", async () => {
    const oldGoToAllMail = vi.fn();
    const newGoToAllMail = vi.fn();
    const replyAll = vi.fn();
    const view = (screenName: "old" | "new") => (
      <ShortcutsProvider scopes={MAIL_SCOPES}>
        {screenName === "old" ? (
          <Bindings
            key="old"
            handlers={{ goToAllMail: oldGoToAllMail }}
            isDesktopApp={false}
          />
        ) : (
          <Bindings
            key="new"
            handlers={{ goToAllMail: newGoToAllMail, replyAll }}
            isDesktopApp={false}
          />
        )}
      </ShortcutsProvider>
    );
    const { rerender } = render(view("old"));

    press({ key: "g", code: "KeyG" });
    await act(async () => rerender(view("new")));
    press({ key: "a", code: "KeyA" });

    expect(oldGoToAllMail).not.toHaveBeenCalled();
    expect(newGoToAllMail).not.toHaveBeenCalled();
    expect(replyAll).toHaveBeenCalledOnce();
  });

  it("keeps a pending G while the hook that started it re-registers", async () => {
    const goToAllMail = vi.fn();
    const view = (withStar: boolean) => (
      <ShortcutsProvider scopes={MAIL_SCOPES}>
        <Bindings
          handlers={withStar ? { goToAllMail, star: vi.fn() } : { goToAllMail }}
          isDesktopApp={false}
        />
      </ShortcutsProvider>
    );
    const { rerender } = render(view(false));

    press({ key: "g", code: "KeyG" });
    await act(async () => rerender(view(true)));
    press({ key: "a", code: "KeyA" });

    expect(goToAllMail).toHaveBeenCalledOnce();
  });

  it("goes to Spam and Trash with G then a shifted symbol", () => {
    const goToSpam = vi.fn();
    const goToTrash = vi.fn();
    const markSpam = vi.fn();
    const deleteThread = vi.fn();
    renderShortcuts({ goToSpam, goToTrash, markSpam, delete: deleteThread });

    press({ key: "g", code: "KeyG" });
    press({ key: "!", code: "Digit1", shiftKey: true });
    press({ key: "g", code: "KeyG" });
    press({ key: "#", code: "Digit3", shiftKey: true });

    expect(goToSpam).toHaveBeenCalledOnce();
    expect(goToTrash).toHaveBeenCalledOnce();
    expect(markSpam).not.toHaveBeenCalled();
    expect(deleteThread).not.toHaveBeenCalled();
  });

  it("toggles read state with U and marks not done with Shift+E", () => {
    const toggleRead = vi.fn();
    const markNotDone = vi.fn();
    const archive = vi.fn();
    renderShortcuts({ toggleRead, markNotDone, archive });

    press({ key: "u", code: "KeyU" });
    press({ key: "E", code: "KeyE", shiftKey: true });

    expect(toggleRead).toHaveBeenCalledOnce();
    expect(markNotDone).toHaveBeenCalledOnce();
    expect(archive).not.toHaveBeenCalled();
  });

  it("unsubscribes with Cmd+U and filters unread with Shift+U", () => {
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue("Macintosh");
    const unsubscribe = vi.fn();
    const filterUnread = vi.fn();
    const toggleRead = vi.fn();
    renderShortcuts({ unsubscribe, filterUnread, toggleRead });

    press({ key: "u", code: "KeyU", metaKey: true });
    press({ key: "U", code: "KeyU", shiftKey: true });

    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(filterUnread).toHaveBeenCalledOnce();
    expect(toggleRead).not.toHaveBeenCalled();
  });

  it("pops out reply, reply all and forward with Shift+R, Shift+Enter and Shift+F", () => {
    const filterNoReplyOrPopOutReply = vi.fn();
    const replyAllPopOut = vi.fn();
    const forwardPopOut = vi.fn();
    const reply = vi.fn();
    const open = vi.fn();
    const forward = vi.fn();
    renderShortcuts({
      filterNoReplyOrPopOutReply,
      replyAllPopOut,
      forwardPopOut,
      reply,
      open,
      forward,
    });

    press({ key: "R", code: "KeyR", shiftKey: true });
    press({ key: "Enter", code: "Enter", shiftKey: true });
    press({ key: "F", code: "KeyF", shiftKey: true });

    expect(filterNoReplyOrPopOutReply).toHaveBeenCalledOnce();
    expect(replyAllPopOut).toHaveBeenCalledOnce();
    expect(forwardPopOut).toHaveBeenCalledOnce();
    expect(reply).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
  });

  it("leaves Shift+R to the field while the user is typing", () => {
    const filterNoReplyOrPopOutReply = vi.fn();
    renderShortcuts({ filterNoReplyOrPopOutReply });

    press(
      { key: "R", code: "KeyR", shiftKey: true },
      screen.getByRole("textbox"),
    );

    expect(filterNoReplyOrPopOutReply).not.toHaveBeenCalled();
  });

  it.each([
    ["Macintosh"],
    ["Windows NT 10.0"],
  ])("keeps Ctrl+/ for the page link and Cmd+/ for pop out and search on %s", (userAgent) => {
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(userAgent);
    const copyPageLink = vi.fn();
    const popOutDraftAndSearch = vi.fn();
    renderShortcuts({ copyPageLink, popOutDraftAndSearch });
    const textbox = screen.getByRole("textbox");

    press({ key: "/", code: "Slash", ctrlKey: true });
    expect(copyPageLink).toHaveBeenCalledOnce();
    expect(popOutDraftAndSearch).not.toHaveBeenCalled();

    press({ key: "/", code: "Slash", metaKey: true }, textbox);
    expect(popOutDraftAndSearch).toHaveBeenCalledOnce();
    expect(copyPageLink).toHaveBeenCalledOnce();
  });

  it("pops out and searches with Cmd+/ on a layout that types / with Shift", () => {
    const copyPageLink = vi.fn();
    const popOutDraftAndSearch = vi.fn();
    const help = vi.fn();
    renderShortcuts({ copyPageLink, popOutDraftAndSearch, help });

    // German Mac layout: / is Shift+7.
    press(
      { key: "/", code: "Digit7", metaKey: true, shiftKey: true },
      screen.getByRole("textbox"),
    );

    expect(popOutDraftAndSearch).toHaveBeenCalledOnce();
    expect(copyPageLink).not.toHaveBeenCalled();
    expect(help).not.toHaveBeenCalled();
  });

  it("scrolls with Space and moves through messages with N", () => {
    const scrollDown = vi.fn();
    const scrollUp = vi.fn();
    const nextMessage = vi.fn();
    const previousMessage = vi.fn();
    renderShortcuts({ scrollDown, scrollUp, nextMessage, previousMessage });

    press({ key: " ", code: "Space" });
    press({ key: " ", code: "Space", shiftKey: true });
    press({ key: "n", code: "KeyN" });
    press({ key: "N", code: "KeyN", shiftKey: true });

    expect(scrollDown).toHaveBeenCalledOnce();
    expect(scrollUp).toHaveBeenCalledOnce();
    expect(nextMessage).toHaveBeenCalledOnce();
    expect(previousMessage).toHaveBeenCalledOnce();
  });

  it("moves to the previous message with P as well as Shift+N", () => {
    const previousMessage = vi.fn();
    const togglePreview = vi.fn();
    renderShortcuts({ previousMessage, togglePreview });

    press({ key: "p", code: "KeyP" });
    press({ key: "N", code: "KeyN", shiftKey: true });

    expect(previousMessage).toHaveBeenCalledTimes(2);
    expect(togglePreview).not.toHaveBeenCalled();
  });

  it("takes Cmd+O and Cmd+P from the browser for the open conversation", () => {
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue("Macintosh");
    const openLinksAndAttachments = vi.fn();
    const print = vi.fn();
    renderShortcuts({ openLinksAndAttachments, print });

    const open = press({ key: "o", code: "KeyO", metaKey: true });
    const printing = press({ key: "p", code: "KeyP", metaKey: true });

    expect(openLinksAndAttachments).toHaveBeenCalledOnce();
    expect(print).toHaveBeenCalledOnce();
    expect(open.defaultPrevented).toBe(true);
    expect(printing.defaultPrevented).toBe(true);
  });

  it("takes Cmd+O and Cmd+P from the browser in the inline reply too", () => {
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue("Macintosh");
    const openLinksAndAttachments = vi.fn();
    const print = vi.fn();
    renderShortcuts({ openLinksAndAttachments, print }, MAIL_SCOPES, true);
    const field = document.querySelector("form textarea")!;
    const editor = screen.getByRole("textbox", { name: "Email message" });

    const open = press({ key: "o", code: "KeyO", metaKey: true }, field);
    const printing = press({ key: "p", code: "KeyP", metaKey: true }, editor);

    expect(openLinksAndAttachments).toHaveBeenCalledOnce();
    expect(print).toHaveBeenCalledOnce();
    expect(open.defaultPrevented).toBe(true);
    expect(printing.defaultPrevented).toBe(true);
  });

  it("leaves Cmd+O in the message editor to its text colour", () => {
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue("Macintosh");
    const openLinksAndAttachments = vi.fn();
    renderShortcuts({ openLinksAndAttachments }, MAIL_SCOPES, true);
    const editor = screen.getByRole("textbox", { name: "Email message" });

    const open = press({ key: "o", code: "KeyO", metaKey: true }, editor);

    expect(openLinksAndAttachments).not.toHaveBeenCalled();
    expect(open.defaultPrevented).toBe(false);
  });

  it("leaves Cmd+O and Cmd+P alone in a dialog's field, such as the compose window", () => {
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue("Macintosh");
    const openLinksAndAttachments = vi.fn();
    const print = vi.fn();
    renderShortcuts({ openLinksAndAttachments, print });
    const dialog = screen.getByRole("dialog", { name: "Test dialog" });
    const field = document.createElement("input");
    dialog.appendChild(field);

    press({ key: "o", code: "KeyO", metaKey: true }, field);
    press({ key: "p", code: "KeyP", metaKey: true }, field);

    expect(openLinksAndAttachments).not.toHaveBeenCalled();
    expect(print).not.toHaveBeenCalled();
  });

  it("toggles Auto Summarize with I and shows folders with Left arrow, but not while typing", () => {
    const toggleAutoSummarize = vi.fn();
    const showFolders = vi.fn();
    renderShortcuts({ toggleAutoSummarize, showFolders });

    press({ key: "i", code: "KeyI" });
    press({ key: "ArrowLeft", code: "ArrowLeft" });
    const textarea = document.querySelector("textarea")!;
    press({ key: "i", code: "KeyI" }, textarea);
    press({ key: "ArrowLeft", code: "ArrowLeft" }, textarea);

    expect(toggleAutoSummarize).toHaveBeenCalledOnce();
    expect(showFolders).toHaveBeenCalledOnce();
  });

  it("lets an abandoned sequence prefix through to the next shortcut", () => {
    const backToApp = vi.fn();
    const previous = vi.fn();
    renderShortcuts({ backToApp, previous });

    // `g` starts a sequence that `k` doesn't complete, so `k` must still move
    // rather than being eaten by the dangling prefix.
    press({ key: "g", code: "KeyG" });
    press({ key: "k", code: "KeyK" });

    expect(previous).toHaveBeenCalledOnce();
    expect(backToApp).not.toHaveBeenCalled();
  });

  it("treats A on its own as reply all", () => {
    const backToApp = vi.fn();
    const replyAll = vi.fn();
    renderShortcuts({ backToApp, replyAll });

    press({ key: "a", code: "KeyA" });

    expect(replyAll).toHaveBeenCalledOnce();
    expect(backToApp).not.toHaveBeenCalled();
  });

  describe("international keyboards", () => {
    // QWERTZ swaps Y and Z: the key printed Z sits where QWERTY has Y.
    it("runs only undo for Z on a German keyboard, not the key in Y's place", () => {
      const undo = vi.fn();
      const removeLabel = vi.fn();
      renderShortcuts({ undo, removeLabel });

      press({ key: "z", code: "KeyY" });
      expect(undo).toHaveBeenCalledOnce();
      expect(removeLabel).not.toHaveBeenCalled();

      press({ key: "y", code: "KeyZ" });
      expect(removeLabel).toHaveBeenCalledOnce();
      expect(undo).toHaveBeenCalledOnce();
    });

    it("does not reply all for Q on a French keyboard", () => {
      const replyAll = vi.fn();
      renderShortcuts({ replyAll });

      press({ key: "q", code: "KeyA" });
      expect(replyAll).not.toHaveBeenCalled();

      press({ key: "a", code: "KeyQ" });
      expect(replyAll).toHaveBeenCalledOnce();
    });

    it("still takes a letter by position on a layout without Latin letters", () => {
      const archive = vi.fn();
      renderShortcuts({ archive });

      press({ key: "у", code: "KeyE" });

      expect(archive).toHaveBeenCalledOnce();
    });

    it("searches with slash typed as Shift+7", () => {
      const search = vi.fn();
      renderShortcuts({ search });

      press({ key: "/", code: "Digit7", shiftKey: true });

      expect(search).toHaveBeenCalledOnce();
    });

    it.each([
      ["Option+5 on a Mac", { altKey: true, code: "Digit5" }],
      ["AltGr+8 on Windows", { altKey: true, ctrlKey: true, code: "Digit8" }],
      [
        "Shift+Option+5 on a French Mac",
        {
          altKey: true,
          shiftKey: true,
          code: "Digit5",
        },
      ],
    ])("removes the label and moves on with [ typed as %s", (_, init) => {
      const removeLabelNext = vi.fn();
      renderShortcuts({ removeLabelNext });

      press({ key: "[", ...init });

      expect(removeLabelNext).toHaveBeenCalledOnce();
    });

    it("leaves Option+[ alone on a US Mac, where it types a quote mark", () => {
      const removeLabelNext = vi.fn();
      renderShortcuts({ removeLabelNext });

      press({ key: "\u201c", code: "BracketLeft", altKey: true });

      expect(removeLabelNext).not.toHaveBeenCalled();
    });

    it.each([
      ["removeLabelNext", { key: "Q", code: "KeyQ", shiftKey: true }],
      ["removeLabelPrevious", { key: "W", code: "KeyW", shiftKey: true }],
      ["search", { key: "G", code: "KeyG", shiftKey: true }],
      ["delete", { key: "X", code: "KeyX", shiftKey: true }],
      ["markSpam", { key: "B", code: "KeyB", shiftKey: true }],
      ["help", { key: "Z", code: "KeyZ", shiftKey: true }],
    ] as const)("runs %s from its alternate key", (id, init) => {
      const handler = vi.fn();
      renderShortcuts({ [id]: handler });

      press(init);

      expect(handler).toHaveBeenCalledOnce();
    });

    it.each([
      ["goToSnippets", "n", "KeyN"],
      ["goToSpam", "p", "KeyP"],
      ["goToTrash", "b", "KeyB"],
    ] as const)("runs %s from G then %s", (id, key, code) => {
      const handler = vi.fn();
      const nextMessage = vi.fn();
      renderShortcuts({ [id]: handler, nextMessage });

      press({ key: "g", code: "KeyG" });
      press({ key, code });

      expect(handler).toHaveBeenCalledOnce();
      expect(nextMessage).not.toHaveBeenCalled();
    });

    it("makes a numbered list with ⌘⇧7 in a German draft's message", () => {
      const popOutDraftAndSearch = vi.fn();
      render(
        <ShortcutsProvider scopes={MAIL_SCOPES}>
          <Bindings handlers={{ popOutDraftAndSearch }} isDesktopApp={false} />
          <form data-compose-form="">
            <input aria-label="To" />
            <div
              aria-label="Email message"
              contentEditable
              data-email-editor-root
              role="textbox"
              suppressContentEditableWarning
              tabIndex={0}
            />
          </form>
        </ShortcutsProvider>,
      );

      // German Mac: ⌘⇧7 reports / with Shift, on the 7 key.
      const chord = {
        key: "/",
        code: "Digit7",
        metaKey: true,
        shiftKey: true,
      };
      const inMessage = press(
        chord,
        screen.getByRole("textbox", { name: "Email message" }),
      );
      expect(popOutDraftAndSearch).not.toHaveBeenCalled();
      expect(inMessage.defaultPrevented).toBe(false);

      press(chord, screen.getByRole("textbox", { name: "To" }));
      expect(popOutDraftAndSearch).toHaveBeenCalledOnce();
    });

    it("discards with ⌘⇧, on a German keyboard, where it types ;", () => {
      const discardDraft = vi.fn();
      const insertSnippet = vi.fn();
      renderShortcuts({ discardDraft, insertSnippet });
      const draft = document.querySelector("form textarea")!;

      press({ key: ";", code: "Comma", ctrlKey: true, shiftKey: true }, draft);
      expect(discardDraft).toHaveBeenCalledOnce();
      expect(insertSnippet).not.toHaveBeenCalled();

      // US layout: ⌘⇧, reports <, and ⌘; is still the snippet key.
      press({ key: "<", code: "Comma", ctrlKey: true, shiftKey: true }, draft);
      press({ key: ";", code: "Semicolon", ctrlKey: true }, draft);
      expect(discardDraft).toHaveBeenCalledTimes(2);
      expect(insertSnippet).toHaveBeenCalledOnce();
    });

    it("inserts a snippet with Ö, the key in the semicolon's place", () => {
      const insertSnippet = vi.fn();
      renderShortcuts({ insertSnippet });

      // Insert snippet is a composer key, so it acts inside the draft.
      press(
        { key: "ö", code: "Semicolon", ctrlKey: true },
        document.querySelector("form textarea")!,
      );

      expect(insertSnippet).toHaveBeenCalledOnce();
    });

    it("runs the snippet key once on a US keyboard", () => {
      const insertSnippet = vi.fn();
      renderShortcuts({ insertSnippet });

      press(
        { key: ";", code: "Semicolon", ctrlKey: true },
        document.querySelector("form textarea")!,
      );

      expect(insertSnippet).toHaveBeenCalledOnce();
    });

    it("leaves the semicolon's place alone where it types a letter", () => {
      const insertSnippet = vi.fn();
      renderShortcuts({ insertSnippet });

      // French AZERTY prints M where QWERTY has the semicolon.
      press(
        { key: "m", code: "Semicolon", ctrlKey: true },
        document.querySelector("form textarea")!,
      );

      expect(insertSnippet).not.toHaveBeenCalled();
    });
  });

  it("does not bind keys that have no handler", () => {
    const archive = vi.fn();
    renderShortcuts({ archive });

    const event = press({ key: "z", code: "KeyZ" });

    expect(event.defaultPrevented).toBe(false);
  });
});

describe("focus scopes", () => {
  const ALL_SCOPES: ShortcutScope[] = ["global", "mail", "calendar", "compose"];

  function renderZones(handlers: ShortcutHandlers) {
    return render(
      <ShortcutsProvider scopes={ALL_SCOPES}>
        <Bindings handlers={handlers} isDesktopApp={false} />
        <button type="button">Mail row</button>
        <div data-shortcut-zone="calendar" tabIndex={-1}>
          <button type="button">Event</button>
        </div>
        <form data-shortcut-zone="compose">
          <textarea aria-label="Draft body" />
        </form>
      </ShortcutsProvider>,
    );
  }

  it("moves the calendar with N, P and T only while it has focus", () => {
    const nextMessage = vi.fn();
    const calendarNext = vi.fn();
    const calendarToday = vi.fn();
    renderZones({ nextMessage, calendarNext, calendarToday });
    const event = screen.getByRole("button", { name: "Event" });

    press({ key: "n", code: "KeyN" }, event);
    press({ key: "t", code: "KeyT" }, event);
    expect(calendarNext).toHaveBeenCalledOnce();
    expect(calendarToday).toHaveBeenCalledOnce();
    expect(nextMessage).not.toHaveBeenCalled();

    press(
      { key: "n", code: "KeyN" },
      screen.getByRole("button", { name: "Mail row" }),
    );
    expect(nextMessage).toHaveBeenCalledOnce();
    expect(calendarNext).toHaveBeenCalledOnce();
  });

  it("takes = typed with or without shift as the next day", () => {
    const calendarNext = vi.fn();
    renderZones({ calendarNext });
    const event = screen.getByRole("button", { name: "Event" });

    press({ key: "=", code: "Equal" }, event);
    press({ key: "=", code: "Digit0", shiftKey: true }, event);

    expect(calendarNext).toHaveBeenCalledTimes(2);
  });

  it("gives Escape to the calendar inside it and to the mail outside", () => {
    const backToList = vi.fn();
    const calendarBack = vi.fn();
    renderZones({ backToList, calendarBack });

    press(
      { key: "Escape", code: "Escape" },
      screen.getByRole("button", { name: "Event" }),
    );
    expect(calendarBack).toHaveBeenCalledOnce();
    expect(backToList).not.toHaveBeenCalled();

    press({ key: "Escape", code: "Escape" }, document.body);
    expect(backToList).toHaveBeenCalledOnce();
    expect(calendarBack).toHaveBeenCalledOnce();
  });

  it("opens the week view with 0 in the calendar and the calendar with 0 in the mail", () => {
    const toggleCalendar = vi.fn();
    const calendarWeekView = vi.fn();
    renderZones({ toggleCalendar, calendarWeekView });

    press({ key: "0", code: "Digit0" }, document.body);
    expect(toggleCalendar).toHaveBeenCalledOnce();

    press(
      { key: "0", code: "Digit0" },
      screen.getByRole("button", { name: "Event" }),
    );
    press(
      { key: "2", code: "Digit2" },
      screen.getByRole("button", { name: "Event" }),
    );
    expect(calendarWeekView).toHaveBeenCalledTimes(2);
    expect(toggleCalendar).toHaveBeenCalledOnce();
  });

  it("shares availability with Cmd+Shift+A only inside a draft, while typing", () => {
    const shareAvailability = vi.fn();
    const attachFiles = vi.fn();
    renderZones({ shareAvailability, attachFiles });
    const body = screen.getByRole("textbox", { name: "Draft body" });

    const inDraft = press(
      { key: "a", code: "KeyA", ctrlKey: true, shiftKey: true },
      body,
    );
    expect(shareAvailability).toHaveBeenCalledOnce();
    expect(inDraft.defaultPrevented).toBe(true);

    press(
      { key: "a", code: "KeyA", ctrlKey: true, shiftKey: true },
      document.body,
    );
    expect(shareAvailability).toHaveBeenCalledOnce();

    press({ key: "u", code: "KeyU", ctrlKey: true, shiftKey: true }, body);
    expect(attachFiles).toHaveBeenCalledOnce();
  });
});

function renderShortcuts(
  handlers: ShortcutHandlers,
  scopes: ShortcutScope[] = MAIL_SCOPES,
  withEmailEditor = false,
  isDesktopApp = false,
) {
  return render(
    <ShortcutsProvider scopes={scopes}>
      <Bindings handlers={handlers} isDesktopApp={isDesktopApp} />
      {/* The composer: its keys only act inside a compose form. */}
      <form>
        <textarea />
      </form>
      <div data-split-cycle-zone>
        <button type="button">List row</button>
      </div>
      <button type="button">Send</button>
      <div aria-label="Test dialog" role="dialog">
        <button type="button">Dialog action</button>
      </div>
      {withEmailEditor && (
        <div
          aria-label="Email message"
          contentEditable
          data-email-editor-root
          role="textbox"
          suppressContentEditableWarning
          tabIndex={0}
        />
      )}
    </ShortcutsProvider>,
  );
}

function Bindings({
  handlers,
  isDesktopApp,
}: {
  handlers: ShortcutHandlers;
  isDesktopApp: boolean;
}) {
  useShortcuts(handlers, { isDesktopApp });
  return null;
}

function press(init: KeyboardEventInit, target: Element = document.body) {
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    ...init,
  });
  fireEvent(target, event);
  return event;
}

function SuspendingShortcuts({
  handler,
  pending,
}: {
  handler: () => void;
  pending?: Promise<void>;
}) {
  useShortcuts({ star: handler });
  if (pending) throw pending;
  return <div>Visible conversation</div>;
}

/** A composer-style handler: it takes only presses inside its own form. */
function forForm(formId: string, handler: () => void): ShortcutHandler {
  return (event) => {
    if (!(event?.target instanceof Element)) return SHORTCUT_DECLINED;
    if (event.target.closest("form")?.id !== formId) return SHORTCUT_DECLINED;
    handler();
  };
}
