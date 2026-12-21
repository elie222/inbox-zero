// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { getDefaultStore } from "jotai";
import type React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAIL_SHORTCUT_SCOPES } from "@/lib/shortcuts/registry";
import { ShortcutsProvider } from "@/lib/shortcuts/ShortcutsProvider";
import { useShortcuts } from "@/lib/shortcuts/useShortcuts";
import {
  commandPalettePageAtom,
  type MailCommandContext,
  mailCommandContextAtom,
} from "@/store/command-palette";
import { CommandK } from "./CommandK";

// The real shortcut stack (registry, useShortcuts, provider) and the real
// Remind me helpers run here; only data hooks and the dialog chrome are faked.

vi.mock("@inboxzero/mail-react/MailEngineProvider", () => ({
  useOptionalMailClient: () => null,
}));
vi.mock("@/components/AccountCommandList", () => ({
  AccountCommandList: () => null,
}));
vi.mock("@/hooks/useDisplayedEmail", () => ({
  useDisplayedEmail: () => ({ threadId: null, showEmail: vi.fn() }),
}));
vi.mock("@/hooks/useThread", () => ({
  useThread: () => ({ data: undefined, isLoading: false }),
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "account-1" }),
}));
vi.mock("@/providers/ComposeModalProvider", () => ({
  useComposeModal: () => ({ onOpen: vi.fn() }),
}));
vi.mock("@/components/Toast", () => ({ toastError: vi.fn() }));
vi.mock("@/hooks/useCommandPaletteCommands", () => ({
  useCommandPaletteCommands: () => ({ commands: [], isLoading: false }),
}));
vi.mock("@/app/(app)/[emailAccountId]/mail/mail-command-palette", () => ({
  buildMailCommandPalette: () => [],
}));
vi.mock("@/app/(app)/[emailAccountId]/mail/ShortcutsDialog", () => ({
  ShortcutsDialog: () => null,
}));
vi.mock("@/utils/analytics/mail-usage", () => ({ trackMailAction: vi.fn() }));
// Other groups' Command K pieces, which this test does not exercise; their
// real modules reach server code (actions, Prisma) that jsdom cannot load.
vi.mock("@/app/(app)/[emailAccountId]/mail/use-block-senders", () => ({
  useBlockSenders: () => ({ blockSenders: vi.fn(), unblockSender: vi.fn() }),
}));
vi.mock("@/hooks/useBlockedSenders", () => ({
  useBlockedSenders: () => ({
    data: { blockedSenders: [] },
    isLoading: false,
  }),
}));
vi.mock("@/store/archive-sender-queue", () => ({
  addToArchiveSenderThreadQueue: vi.fn(),
}));
vi.mock("@/store/delete-sender-queue", () => ({
  addToDeleteSenderQueue: vi.fn(),
}));
vi.mock("@/components/bulk-actions/GetMeToZeroDialog", () => ({
  GetMeToZeroDialog: () => null,
}));
vi.mock("@/components/bulk-actions/BulkActionsDialog", () => ({
  BulkActionsDialog: () => null,
}));
vi.mock("@/components/ShortcutCoach", () => ({
  ShortcutCoach: () => null,
}));
vi.mock("@/hooks/useRemoteImagesSetting", () => ({
  useRemoteImagesSetting: () => "ALWAYS",
}));
vi.mock("@/hooks/useUpdateRemoteImagesSetting", () => ({
  useUpdateRemoteImagesSetting: () => vi.fn(),
}));
vi.mock("@/components/NotificationsDialog", () => ({
  NotificationsDialog: () => null,
}));
vi.mock("@/components/ui/command", () => ({
  CommandDialog: ({
    open,
    children,
    commandProps,
  }: {
    open: boolean;
    children: React.ReactNode;
    commandProps: { onKeyDown?: React.KeyboardEventHandler<HTMLDivElement> };
  }) =>
    open ? (
      <div role="dialog">
        <div data-testid="palette" onKeyDown={commandProps.onKeyDown}>
          {children}
        </div>
      </div>
    ) : null,
  CommandEmpty: () => null,
  CommandGroup: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  CommandInput: ({
    value,
    onValueChange,
  }: {
    value: string;
    onValueChange: (value: string) => void;
  }) => (
    <input
      data-testid="palette-input"
      value={value}
      onChange={(event) => onValueChange(event.target.value)}
    />
  ),
  CommandItem: ({
    children,
    onSelect,
  }: {
    children: React.ReactNode;
    onSelect: () => void;
  }) => (
    <button type="button" onClick={onSelect}>
      {children}
    </button>
  ),
  CommandList: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  CommandSeparator: () => null,
  CommandShortcut: () => null,
}));

const splits = vi.hoisted(() => ({ next: vi.fn(), previous: vi.fn() }));

/** Stands in for the mail list, which binds Tab to the next split. */
function SplitCycling() {
  useShortcuts({ nextSplit: splits.next, previousSplit: splits.previous });
  return null;
}

const snooze = vi.fn();
const mailContext: MailCommandContext = {
  actions: { archive: vi.fn(), snooze: { targets: [], run: snooze } },
  hasRead: false,
  hasUnread: true,
  targetCount: 1,
};

function renderApp() {
  return render(
    <>
      <ShortcutsProvider scopes={MAIL_SHORTCUT_SCOPES}>
        <SplitCycling />
      </ShortcutsProvider>
      <CommandK feedbackEnabled={false} />
    </>,
  );
}

function press(target: Element, key: string, init: KeyboardEventInit = {}) {
  let notCancelled = true;
  act(() => {
    notCancelled = fireEvent.keyDown(target, {
      key,
      code: key === "Tab" ? "Tab" : `Key${key.toUpperCase()}`,
      ...init,
    });
  });
  return { defaultPrevented: !notCancelled };
}

function modeBar() {
  return screen.getByTestId("snooze-mode").textContent ?? "";
}

describe("Remind me page of the command palette", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getDefaultStore().set(mailCommandContextAtom, mailContext);
    getDefaultStore().set(commandPalettePageAtom, null);
  });

  afterEach(() => {
    cleanup();
    getDefaultStore().set(mailCommandContextAtom, null);
  });

  it("lets Tab cycle splits while the palette is closed", () => {
    renderApp();
    press(document.body, "Tab");
    expect(splits.next).toHaveBeenCalledTimes(1);
  });

  it("toggles the mode with Tab and Shift+Tab without cycling splits", () => {
    renderApp();
    press(document.body, "h");
    expect(modeBar()).toContain("Only if no reply");

    const input = screen.getByTestId("palette-input");
    expect(press(input, "Tab").defaultPrevented).toBe(true);
    expect(modeBar()).toContain("Regardless of replies");

    expect(press(input, "Tab", { shiftKey: true }).defaultPrevented).toBe(true);
    expect(modeBar()).toContain("Only if no reply");

    expect(splits.next).not.toHaveBeenCalled();
    expect(splits.previous).not.toHaveBeenCalled();
  });

  it("keeps a modified Tab for the browser", () => {
    renderApp();
    press(document.body, "h");
    const input = screen.getByTestId("palette-input");
    expect(press(input, "Tab", { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(modeBar()).toContain("Only if no reply");
  });

  it("snoozes with the mode chosen by Tab", async () => {
    renderApp();
    press(document.body, "h");
    press(screen.getByTestId("palette-input"), "Tab");

    // The Remind me list loads on first use.
    const tomorrow = await screen.findByText("Tomorrow");
    act(() => {
      fireEvent.click(tomorrow);
    });

    expect(snooze).toHaveBeenCalledWith(expect.any(Date), "regardless");
  });

  it("starts each visit on Only if no reply", async () => {
    renderApp();
    press(document.body, "h");
    press(screen.getByTestId("palette-input"), "Tab");
    // The Remind me list loads on first use.
    const tomorrow = await screen.findByText("Tomorrow");
    act(() => {
      fireEvent.click(tomorrow);
    });

    press(document.body, "h");
    expect(modeBar()).toContain("Only if no reply");
    const tomorrowAgain = await screen.findByText("Tomorrow");
    act(() => {
      fireEvent.click(tomorrowAgain);
    });
    expect(snooze).toHaveBeenLastCalledWith(expect.any(Date), "if_no_reply");
  });

  it("parks with Someday regardless of the mode", async () => {
    renderApp();
    press(document.body, "h");
    press(screen.getByTestId("palette-input"), "Tab");
    const someday = await screen.findByText("Someday");
    act(() => {
      fireEvent.click(someday);
    });
    expect(snooze).toHaveBeenCalledWith(null, "someday");
  });
});
