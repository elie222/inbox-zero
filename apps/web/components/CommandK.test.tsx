// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { createStore, getDefaultStore, Provider } from "jotai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ShortcutHandlers } from "@/lib/shortcuts/registry";
import { CommandK } from "./CommandK";
import { admissionRejectionCopy } from "@/utils/mail-engine/admission-notice";
import {
  commandPaletteOpenAtom,
  senderBulkActionsAtom,
  senderFollowUpAtom,
  mailScreenCommandsAtom,
} from "@/store/command-palette";

const displayedEmail = vi.hoisted(() => ({
  showEmail: vi.fn(),
  threadId: "thread-1" as string | null,
}));
const thread = vi.hoisted(() => ({
  data: {
    thread: {
      id: "thread-1",
      messages: [{ id: "message-1" }, { id: "message-2" }],
    },
  } as { thread: { id: string; messages: { id: string }[] } } | undefined,
  isLoading: false,
}));
const mail = vi.hoisted(() => ({
  client: {
    getDiagnostics: vi.fn(),
    submitConversations: vi.fn(),
  },
}));
vi.mock("@inboxzero/mail-react/MailEngineProvider", () => ({
  useOptionalMailClient: () => mail.client,
}));
const notifications = vi.hoisted(() => ({ error: vi.fn() }));
const shortcuts = vi.hoisted(() => ({
  handlers: undefined as ShortcutHandlers | undefined,
}));

const blocking = vi.hoisted(() => ({
  blockSenders: vi.fn(),
  unblockSender: vi.fn(),
  blockedSenders: [] as { id: string; kind: string; value: string }[],
}));
vi.mock("@/app/(app)/[emailAccountId]/mail/use-block-senders", () => ({
  useBlockSenders: () => ({
    blockSenders: blocking.blockSenders,
    unblockSender: blocking.unblockSender,
  }),
}));
vi.mock("@/hooks/useBlockedSenders", () => ({
  useBlockedSenders: () => ({
    data: { blockedSenders: blocking.blockedSenders },
    isLoading: false,
  }),
}));
vi.mock("@/store/archive-sender-queue", () => ({
  addToArchiveSenderThreadQueue: vi.fn(),
}));
vi.mock("@/store/delete-sender-queue", () => ({
  addToDeleteSenderQueue: vi.fn(),
}));
vi.mock("@/components/AccountCommandList", () => ({
  AccountCommandList: () => null,
}));
vi.mock("@/hooks/useDisplayedEmail", () => ({
  useDisplayedEmail: () => ({
    threadId: displayedEmail.threadId,
    showEmail: displayedEmail.showEmail,
  }),
}));
vi.mock("@/hooks/useThread", () => ({
  useThread: () => ({ data: thread.data, isLoading: thread.isLoading }),
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "account-1" }),
}));
vi.mock("@/providers/ComposeModalProvider", () => ({
  useComposeModal: () => ({ onOpen: vi.fn() }),
}));
vi.mock("@/components/Toast", () => ({ toastError: notifications.error }));
vi.mock("@/hooks/useCommandPaletteCommands", () => ({
  useCommandPaletteCommands: () => ({ commands: [], isLoading: false }),
}));
vi.mock("@/lib/shortcuts/useShortcuts", () => ({
  useShortcuts: (handlers: ShortcutHandlers) => {
    shortcuts.handlers = handlers;
  },
}));
vi.mock("@/lib/shortcuts/ShortcutsProvider", () => ({
  ShortcutsProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/lib/shortcuts/registry", () => ({
  buildShortcutPaletteCommands: () => [],
  MAIL_SHORTCUT_SCOPES: [],
}));
vi.mock("@/app/(app)/[emailAccountId]/mail/mail-command-palette", () => ({
  buildMailCommandPalette: () => [],
}));
vi.mock("@/components/bulk-actions/GetMeToZeroDialog", () => ({
  GetMeToZeroDialog: () => null,
}));
vi.mock("@/components/bulk-actions/BulkActionsDialog", () => ({
  BulkActionsDialog: () => null,
}));
vi.mock("@/app/(app)/[emailAccountId]/mail/ShortcutsDialog", () => ({
  ShortcutsDialog: () => null,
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
vi.mock("@/app/(app)/[emailAccountId]/mail/snooze-command-palette", () => ({
  buildSnoozeCommandPalette: () => [],
  DEFAULT_SNOOZE_MODE: "if_no_reply",
  isSnoozeModeToggleKey: () => false,
  toggleSnoozeMode: (mode: string) =>
    mode === "if_no_reply" ? "regardless" : "if_no_reply",
}));
vi.mock("@/lib/commands/fuzzy-search", () => ({ fuzzySearch: () => [] }));
const notificationsDialog = vi.hoisted(() => ({ open: false }));
vi.mock("@/components/NotificationsDialog", () => ({
  NotificationsDialog: ({ open }: { open: boolean }) => {
    notificationsDialog.open = open;
    return null;
  },
}));
vi.mock("@/components/ui/command", () => ({
  CommandDialog: ({ children }: { children: React.ReactNode }) => children,
  CommandEmpty: () => null,
  CommandGroup: ({ children }: { children: React.ReactNode }) => children,
  CommandInput: () => null,
  CommandItem: ({
    children,
    onSelect,
  }: {
    children: React.ReactNode;
    onSelect?: () => void;
  }) => (
    <button type="button" onClick={onSelect}>
      {children}
    </button>
  ),
  CommandList: ({ children }: { children: React.ReactNode }) => children,
  CommandSeparator: () => null,
  CommandShortcut: () => null,
}));

describe("CommandK side-panel actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    displayedEmail.threadId = "thread-1";
    thread.data = {
      thread: {
        id: "thread-1",
        messages: [{ id: "message-1" }, { id: "message-2" }],
      },
    };
    thread.isLoading = false;
    mail.client.getDiagnostics.mockResolvedValue({ revision: 1 });
    mail.client.submitConversations.mockResolvedValue({ status: "queued" });
    shortcuts.handlers = undefined;
  });

  afterEach(cleanup);

  it("queues archive through the engine before closing the viewer", async () => {
    const persisted = Promise.withResolvers<{ status: string }>();
    mail.client.submitConversations.mockReturnValue(persisted.promise);
    render(<CommandK feedbackEnabled />);

    let archive: Promise<void> | undefined;
    act(() => {
      archive = shortcuts.handlers?.archive?.() as Promise<void> | undefined;
    });

    await waitFor(() =>
      expect(mail.client.submitConversations).toHaveBeenCalledWith(
        expect.objectContaining({
          accountId: "account-1",
          conversations: [
            { accountId: "account-1", conversationId: "thread-1" },
          ],
          change: { kind: "archive" },
        }),
      ),
    );
    expect(displayedEmail.showEmail).not.toHaveBeenCalled();

    persisted.resolve({ status: "queued" });
    await act(async () => archive);
    expect(displayedEmail.showEmail).toHaveBeenCalledWith(null);
  });

  it("offers Get Me To Zero and Bulk Actions", () => {
    render(<CommandK feedbackEnabled />);

    expect(screen.getByText("Get Me To Zero")).toBeTruthy();
    expect(screen.getByText("Bulk Actions")).toBeTruthy();
  });

  it("keeps the viewer open when durable storage fails", async () => {
    mail.client.submitConversations.mockRejectedValue(
      new Error("storage unavailable"),
    );
    render(<CommandK feedbackEnabled />);

    await act(async () => shortcuts.handlers?.archive?.());

    expect(displayedEmail.showEmail).not.toHaveBeenCalled();
    expect(notifications.error).toHaveBeenCalledWith({
      description: "Couldn't queue archiving this email",
    });
  });

  it("explains a full command queue instead of a generic archive failure", async () => {
    mail.client.submitConversations.mockResolvedValue({
      status: "rejected",
      code: "queue_full",
    });
    render(<CommandK feedbackEnabled />);

    await act(async () => shortcuts.handlers?.archive?.());

    expect(displayedEmail.showEmail).not.toHaveBeenCalled();
    expect(notifications.error).toHaveBeenCalledWith({
      description: admissionRejectionCopy("queue_full"),
    });
  });

  it("keeps star bound while the side-panel thread is loading", async () => {
    thread.data = undefined;
    thread.isLoading = true;
    render(<CommandK feedbackEnabled />);
    await act(async () => shortcuts.handlers?.star?.());
    expect(mail.client.submitConversations).not.toHaveBeenCalled();
    expect(notifications.error).toHaveBeenCalledWith({
      description: "Email is still loading",
    });
  });

  it("stars the displayed thread through the engine", async () => {
    render(<CommandK feedbackEnabled />);
    await act(async () => shortcuts.handlers?.star?.());
    expect(mail.client.submitConversations).toHaveBeenCalledWith(
      expect.objectContaining({
        change: { kind: "set_starred", starred: true },
      }),
    );
  });

  it("keeps archive bound while the full thread snapshot is loading", async () => {
    thread.data = undefined;
    thread.isLoading = true;
    render(<CommandK feedbackEnabled />);

    expect(shortcuts.handlers?.archive).toBeTypeOf("function");

    await act(async () => shortcuts.handlers?.archive?.());

    expect(mail.client.submitConversations).not.toHaveBeenCalled();
    expect(displayedEmail.showEmail).not.toHaveBeenCalled();
    expect(notifications.error).toHaveBeenCalledWith({
      description: "Email is still loading",
    });
  });

  it("opens a forward composer for the latest side-panel message", () => {
    render(<CommandK feedbackEnabled />);

    act(() => shortcuts.handlers?.forward?.());

    expect(displayedEmail.showEmail).toHaveBeenCalledWith({
      threadId: "thread-1",
      autoOpenForwardForMessageId: "message-2",
      showReplyButton: true,
    });
  });
});

describe("CommandK sender follow-ups and blocking", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    displayedEmail.threadId = null;
    blocking.blockedSenders = [];
  });

  afterEach(cleanup);

  function renderWith(store: ReturnType<typeof createStore>) {
    return render(
      <Provider store={store}>
        <CommandK feedbackEnabled={false} />
      </Provider>,
    );
  }

  it("asks after Unsubscribe and runs Trash all through the mail screen", async () => {
    const store = createStore();
    const trashAll = vi.fn();
    store.set(senderBulkActionsAtom, { markDoneAll: vi.fn(), trashAll });
    store.set(senderFollowUpAtom, {
      kind: "unsubscribe",
      id: "f1",
      emailAccountId: "account-1",
      sender: "news@shop.example",
      senderName: "Shop",
      outcome: "unsubscribed",
    });
    renderWith(store);

    await waitFor(() => expect(store.get(commandPaletteOpenAtom)).toBe(true));
    expect(screen.getByText("Mark done all")).toBeTruthy();
    expect(screen.getByText("Keep conversations")).toBeTruthy();

    act(() => screen.getByText("Trash all").click());
    expect(trashAll).toHaveBeenCalledWith("news@shop.example", "account-1");
    expect(store.get(commandPaletteOpenAtom)).toBe(false);
    expect(store.get(senderFollowUpAtom)).toBeNull();
  });

  it("offers Block address and Block domain after Mark Spam", async () => {
    const store = createStore();
    store.set(senderFollowUpAtom, {
      kind: "spam",
      id: "f2",
      emailAccountId: "account-1",
      senders: ["promo@shop.example"],
    });
    renderWith(store);

    await waitFor(() => expect(store.get(commandPaletteOpenAtom)).toBe(true));
    act(() => screen.getByText("Block domain").click());
    expect(blocking.blockSenders).toHaveBeenCalledWith({
      emailAccountId: "account-1",
      kind: "domain",
      values: ["shop.example"],
    });
  });

  it("doesn't ask after Mark Spam when the sender is already blocked", async () => {
    blocking.blockedSenders = [
      { id: "b1", kind: "domain", value: "shop.example" },
    ];
    const store = createStore();
    store.set(senderFollowUpAtom, {
      kind: "spam",
      id: "f3",
      emailAccountId: "account-1",
      senders: ["promo@shop.example"],
    });
    renderWith(store);

    await waitFor(() => expect(store.get(senderFollowUpAtom)).toBeNull());
    expect(store.get(commandPaletteOpenAtom)).toBe(false);
    expect(screen.queryByText("Don't block")).toBeNull();
  });

  it("lists Blocked Senders with Unblock", async () => {
    blocking.blockedSenders = [
      { id: "b1", kind: "address", value: "promo@shop.example" },
    ];
    const store = createStore();
    renderWith(store);

    act(() => screen.getByText("Blocked Senders").click());
    act(() => screen.getByText("Unblock promo@shop.example").click());
    expect(blocking.unblockSender).toHaveBeenCalledWith({
      emailAccountId: "account-1",
      id: "b1",
      value: "promo@shop.example",
    });
  });
});

describe("CommandK screen commands", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    displayedEmail.threadId = null;
    notificationsDialog.open = false;
  });

  afterEach(() => {
    cleanup();
    getDefaultStore().set(mailScreenCommandsAtom, null);
  });

  it("offers Notifications, which opens its dialog", () => {
    render(<CommandK feedbackEnabled={false} />);
    expect(screen.queryByText("New Split Inbox from search")).toBeNull();
    expect(notificationsDialog.open).toBe(false);
    act(() => {
      screen.getByText("Notifications").click();
    });
    expect(notificationsDialog.open).toBe(true);
    expect(getDefaultStore().get(commandPaletteOpenAtom)).toBe(false);
  });

  it("offers New Split Inbox from search while the mail screen has a search", () => {
    const newSplitFromSearch = vi.fn();
    getDefaultStore().set(mailScreenCommandsAtom, { newSplitFromSearch });
    render(<CommandK feedbackEnabled={false} />);
    act(() => {
      screen.getByText("New Split Inbox from search").click();
    });
    expect(newSplitFromSearch).toHaveBeenCalledOnce();
  });
});
