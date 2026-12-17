// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ListThread } from "./types";
import {
  type ThreadActionTarget,
  useThreadActions,
} from "./use-thread-actions";
import { admissionRejectionCopy } from "@/utils/mail-engine/admission-notice";

const notifications = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
}));
const mail = vi.hoisted(() => ({
  client: {
    cancelOperation: vi.fn(),
    getDiagnostics: vi.fn(),
    submitConversations: vi.fn(),
  },
}));

vi.mock("sonner", () => ({ toast: notifications }));
const toasts = vi.hoisted(() => ({
  releaseLatestToastUndo: vi.fn(),
  toastUndo: vi.fn(),
}));

vi.mock("@/components/Toast", () => toasts);
vi.mock("@inboxzero/mail-react/MailEngineProvider", () => ({
  useOptionalMailClient: () => mail.client,
}));
const muteActions = vi.hoisted(() => ({
  getMutedLabelAction: vi.fn(),
  setThreadsMutedAction: vi.fn(),
}));
vi.mock("@/utils/actions/mute", () => muteActions);

describe("useThreadActions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mail.client.getDiagnostics.mockResolvedValue({ revision: 1 });
    mail.client.submitConversations.mockResolvedValue({ status: "queued" });
    mail.client.cancelOperation.mockResolvedValue({ status: "cancelled" });
  });

  it("archives through the engine with the observed revision", async () => {
    const { result } = renderActions();
    await act(() => result.current.archive(["thread"]));
    expect(mail.client.submitConversations).toHaveBeenCalledWith({
      accountId: "account",
      commandId: expect.any(String),
      conversations: [{ accountId: "account", conversationId: "thread" }],
      change: { kind: "archive" },
      observedRevision: 1,
    });
  });

  it("archives a multi-thread selection as one engine command", async () => {
    const threads = [
      createThread(["INBOX"], "one"),
      createThread(["INBOX"], "two"),
    ];
    const { result } = renderActions({ threads });
    let archived: string[] = [];
    await act(async () => {
      archived = await result.current.archive(threads.map((t) => t.id));
    });
    expect(archived).toHaveLength(2);
    expect(mail.client.submitConversations).toHaveBeenCalledTimes(1);
    expect(mail.client.submitConversations).toHaveBeenCalledWith(
      expect.objectContaining({
        conversations: [
          { accountId: "account", conversationId: "one" },
          { accountId: "account", conversationId: "two" },
        ],
      }),
    );
  });

  it("submits one command per account for a combined inbox selection", async () => {
    const threads = [
      { ...createThread(["INBOX"], "shared"), account: { id: "work" } },
      { ...createThread(["INBOX"], "shared"), account: { id: "home" } },
    ] as unknown as ListThread[];
    const { result } = renderActions({ threads });
    let archived: string[] = [];
    await act(async () => {
      archived = await result.current.archive(["work:shared", "home:shared"]);
    });
    expect(archived).toEqual(["work:shared", "home:shared"]);
    expect(
      mail.client.submitConversations.mock.calls.map(([command]) => ({
        accountId: command.accountId,
        conversations: command.conversations,
      })),
    ).toEqual([
      {
        accountId: "work",
        conversations: [{ accountId: "work", conversationId: "shared" }],
      },
      {
        accountId: "home",
        conversations: [{ accountId: "home", conversationId: "shared" }],
      },
    ]);

    await act(() => result.current.undo());
    expect(
      mail.client.cancelOperation.mock.calls.map(([key]) => key.accountId),
    ).toEqual(["work", "home"]);
  });

  it("undoes an already-running multi-thread archive with one unarchive command", async () => {
    mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
    const threads = [
      createThread(["INBOX"], "one"),
      createThread(["INBOX"], "two"),
    ];
    const { result } = renderActions({ threads });
    await act(() => result.current.archive(threads.map((t) => t.id)));
    mail.client.submitConversations.mockClear();
    let restored: string[] = [];
    await act(async () => {
      restored = await result.current.undo();
    });
    expect(restored).toHaveLength(2);
    expect(mail.client.cancelOperation).toHaveBeenCalledTimes(1);
    expect(mail.client.submitConversations).toHaveBeenCalledTimes(1);
    expect(mail.client.submitConversations).toHaveBeenCalledWith(
      expect.objectContaining({
        change: { kind: "unarchive" },
        conversations: [
          { accountId: "account", conversationId: "one" },
          { accountId: "account", conversationId: "two" },
        ],
      }),
    );
  });

  it("moves an archived thread to the inbox and undoes it by archiving again", async () => {
    mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
    const { result } = renderActions({ threads: [createThread(["SENT"])] });
    await act(() => result.current.moveToInbox(["thread"]));
    expect(mail.client.submitConversations).toHaveBeenCalledWith(
      expect.objectContaining({ change: { kind: "unarchive" } }),
    );
    mail.client.submitConversations.mockClear();
    await act(() => result.current.undo());
    expect(mail.client.submitConversations).toHaveBeenCalledWith(
      expect.objectContaining({ change: { kind: "archive" } }),
    );
  });

  it("does not archive a missing row", async () => {
    const { result } = renderActions({ threads: [] });
    await act(() => result.current.archive(["missing-thread"]));
    expect(mail.client.submitConversations).not.toHaveBeenCalled();
    expect(notifications.error).toHaveBeenCalledWith(
      "Couldn't queue archiving",
    );
  });

  it("explains a full command queue instead of a generic archive failure", async () => {
    mail.client.submitConversations.mockResolvedValue({
      status: "rejected",
      code: "queue_full",
    });
    const { result } = renderActions();
    await act(() => result.current.archive(["thread"]));
    expect(notifications.error).toHaveBeenCalledWith(
      admissionRejectionCopy("queue_full"),
    );
  });

  it("returns no queued keys when the engine rejects marking as spam", async () => {
    // The mail screen offers Block sender only for conversations that queued.
    mail.client.submitConversations.mockResolvedValue({
      status: "rejected",
      code: "queue_full",
    });
    const { result } = renderActions();
    let queued: string[] = ["unset"];
    await act(async () => {
      queued = await result.current.markSpam(["thread"]);
    });
    expect(queued).toEqual([]);
    expect(notifications.success).not.toHaveBeenCalled();
  });

  it("returns the queued key when marking as spam is accepted", async () => {
    const { result } = renderActions();
    let queued: string[] = [];
    await act(async () => {
      queued = await result.current.markSpam(["thread"]);
    });
    expect(queued).toEqual(["thread"]);
    expect(mail.client.submitConversations).toHaveBeenCalledWith(
      expect.objectContaining({ change: { kind: "set_spam", spam: true } }),
    );
  });

  it("reports the restored thread when undo comes from the toast", async () => {
    const onRestore = vi.fn();
    const { result } = renderActions({ onRestore });
    await act(() => result.current.archive(["thread"]));
    const [{ onUndo }] = toasts.toastUndo.mock.calls[0];
    await act(async () => {
      onUndo();
      await vi.waitFor(() => expect(onRestore).toHaveBeenCalled());
    });
    expect(onRestore).toHaveBeenCalledWith([
      expect.objectContaining({
        emailAccountId: "account",
        key: "thread",
        threadId: "thread",
      }),
    ]);
  });

  it("cancels an in-flight archive on undo", async () => {
    const { result } = renderActions();
    await act(() => result.current.archive(["thread"]));
    await act(() => result.current.undo());
    expect(mail.client.cancelOperation).toHaveBeenCalledWith({
      accountId: "account",
      operationId: expect.any(String),
    });
  });

  it("undoes an archive that is still being queued when undo is pressed", async () => {
    let admit = (_admission: { status: "queued" }) => {};
    mail.client.submitConversations.mockReturnValueOnce(
      new Promise((resolve) => {
        admit = resolve;
      }),
    );
    const { result } = renderActions();
    let restored: string[] = [];
    await act(async () => {
      const archived = result.current.archive(["thread"]);
      const undone = result.current
        .waitForPendingUndoable()
        .then(() => result.current.undo());
      await vi.waitFor(() =>
        expect(mail.client.submitConversations).toHaveBeenCalled(),
      );
      admit({ status: "queued" });
      await archived;
      restored = await undone;
    });
    expect(mail.client.cancelOperation).toHaveBeenCalledWith({
      accountId: "account",
      operationId: expect.any(String),
    });
    expect(restored).toEqual(["thread"]);
  });

  it("labels a selection as one command and undoes it by removing the label", async () => {
    mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
    const threads = [
      createThread(["INBOX"], "one"),
      createThread(["INBOX"], "two"),
    ];
    const { result } = renderActions({ threads });
    let labeled: string[] = [];
    await act(async () => {
      labeled = await result.current.applyLabel(["one", "two"], "label-1");
    });
    expect(labeled).toEqual(["one", "two"]);
    expect(mail.client.submitConversations).toHaveBeenCalledTimes(1);
    expect(mail.client.submitConversations).toHaveBeenCalledWith(
      expect.objectContaining({
        change: {
          kind: "set_membership",
          membership: "label",
          id: "label-1",
          present: true,
        },
      }),
    );
    expect(toasts.toastUndo).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Label applied to 2 conversations",
      }),
    );

    mail.client.submitConversations.mockClear();
    await act(() => result.current.undo());
    expect(
      mail.client.submitConversations.mock.calls.map(([call]) => call.change),
    ).toEqual([
      {
        kind: "set_membership",
        membership: "label",
        id: "label-1",
        present: false,
      },
    ]);
  });

  it("tells the caller which conversations moved split and which undo put back", async () => {
    mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
    const onApplied = vi.fn();
    const onUndone = vi.fn();
    const { result } = renderActions({
      threads: [createThread(["INBOX", "IMPORTANT"])],
    });

    await act(() =>
      result.current.setImportance(["thread"], false, { onApplied, onUndone }),
    );
    expect(onApplied).toHaveBeenCalledWith([
      expect.objectContaining({ threadId: "thread" }),
    ]);
    expect(onUndone).not.toHaveBeenCalled();

    await act(() => result.current.undo());
    expect(onUndone).toHaveBeenCalledWith([
      expect.objectContaining({ threadId: "thread" }),
    ]);
  });

  it("moves with a label and an archive, and undo reverses both", async () => {
    const { result } = renderActions();
    await act(() =>
      result.current.applyLabel(["thread"], "label-1", { archive: true }),
    );
    expect(
      mail.client.submitConversations.mock.calls.map(([call]) => call.change),
    ).toEqual([
      {
        kind: "set_membership",
        membership: "label",
        id: "label-1",
        present: true,
      },
      { kind: "archive" },
    ]);
    expect(toasts.toastUndo).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Moved" }),
    );

    mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
    mail.client.submitConversations.mockClear();
    await act(() => result.current.undo());
    expect(mail.client.cancelOperation).toHaveBeenCalledTimes(2);
    expect(
      mail.client.submitConversations.mock.calls.map(([call]) => call.change),
    ).toEqual([
      { kind: "unarchive" },
      {
        kind: "set_membership",
        membership: "label",
        id: "label-1",
        present: false,
      },
    ]);
  });

  it("keeps a label the thread already had when the label is undone", async () => {
    mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
    const onRestore = vi.fn();
    const threads = [
      createThread(["INBOX", "label-1"], "had"),
      createThread(["INBOX"], "new"),
    ];
    const { result } = renderActions({ onRestore, threads });
    await act(() => result.current.applyLabel(["had", "new"], "label-1"));
    mail.client.submitConversations.mockClear();

    await act(() => result.current.undo());

    expect(mail.client.submitConversations).toHaveBeenCalledTimes(1);
    expect(mail.client.submitConversations).toHaveBeenCalledWith(
      expect.objectContaining({
        conversations: [{ accountId: "account", conversationId: "new" }],
      }),
    );
    // Labeling never took the threads out of view, so the reader stays put.
    expect(onRestore).not.toHaveBeenCalled();
  });

  it("puts the label back off a thread whose move couldn't archive it", async () => {
    mail.client.submitConversations
      .mockResolvedValueOnce({ status: "queued" })
      .mockResolvedValueOnce({ status: "rejected", code: "queue_full" });
    const { result } = renderActions();
    let moved: string[] = [];
    await act(async () => {
      moved = await result.current.applyLabel(["thread"], "label-1", {
        archive: true,
      });
    });

    expect(moved).toEqual([]);
    expect(
      mail.client.submitConversations.mock.calls.map(([call]) => call.change),
    ).toEqual([
      {
        kind: "set_membership",
        membership: "label",
        id: "label-1",
        present: true,
      },
      { kind: "archive" },
      {
        kind: "set_membership",
        membership: "label",
        id: "label-1",
        present: false,
      },
    ]);
    // The label command may hold other threads, so it isn't cancelled.
    expect(mail.client.cancelOperation).not.toHaveBeenCalled();
    expect(toasts.toastUndo).not.toHaveBeenCalled();
  });

  it("doesn't let an archive still being queued become undoable after a later folder move", async () => {
    let admitArchive = (_admission: { status: "queued" }) => {};
    mail.client.submitConversations.mockReturnValueOnce(
      new Promise((resolve) => {
        admitArchive = resolve;
      }),
    );
    const { result } = renderActions();
    await act(async () => {
      const archived = result.current.archive(["thread"]);
      const moved = result.current.moveToFolder(["thread"], "folder-1");
      await vi.waitFor(() =>
        expect(mail.client.submitConversations).toHaveBeenCalledTimes(1),
      );
      admitArchive({ status: "queued" });
      await Promise.all([archived, moved]);
    });

    expect(
      mail.client.submitConversations.mock.calls.map(([call]) => call.change),
    ).toEqual([{ kind: "archive" }, { kind: "move", folderId: "folder-1" }]);
    await act(() => result.current.undo());
    expect(mail.client.cancelOperation).not.toHaveBeenCalled();
  });

  it("moves into a folder without offering an undo it can't honour", async () => {
    const { result } = renderActions();
    await act(() => result.current.moveToFolder(["thread"], "folder-1"));
    expect(mail.client.submitConversations).toHaveBeenCalledWith(
      expect.objectContaining({
        change: { kind: "move", folderId: "folder-1" },
      }),
    );
    expect(toasts.toastUndo).not.toHaveBeenCalled();
    expect(toasts.releaseLatestToastUndo).toHaveBeenCalled();
    expect(notifications.success).toHaveBeenCalledWith("Moved");

    await act(() => result.current.undo());
    expect(mail.client.cancelOperation).not.toHaveBeenCalled();
  });
});

describe("mute", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mail.client.getDiagnostics.mockResolvedValue({ revision: 1 });
    mail.client.submitConversations.mockResolvedValue({ status: "queued" });
    mail.client.cancelOperation.mockResolvedValue({ status: "cancelled" });
    muteActions.getMutedLabelAction.mockResolvedValue({
      data: { id: "Label_m", name: "Inbox Zero/Muted" },
    });
    muteActions.setThreadsMutedAction.mockResolvedValue({});
  });

  const changes = () =>
    mail.client.submitConversations.mock.calls.map(([call]) => call.change);

  it("labels, reads and archives through the engine, then records the mute", async () => {
    const { result } = renderActions();
    let muted: string[] = [];
    await act(async () => {
      muted = await result.current.mute(["thread"]);
    });
    expect(muted).toEqual(["thread"]);
    expect(changes()).toEqual([
      {
        kind: "set_membership",
        membership: "label",
        id: "Label_m",
        present: true,
      },
      { kind: "set_read", read: true },
      { kind: "archive" },
    ]);
    expect(muteActions.setThreadsMutedAction).toHaveBeenCalledWith("account", {
      threadIds: ["thread"],
      muted: true,
    });
    expect(toasts.toastUndo).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Muted" }),
    );
  });

  it("asks the server for the label once per account", async () => {
    const { result } = renderActions();
    await act(() => result.current.mute(["thread"]));
    await act(() => result.current.mute(["thread"]));
    expect(muteActions.getMutedLabelAction).toHaveBeenCalledTimes(1);
    expect(muteActions.getMutedLabelAction).toHaveBeenCalledWith("account");
  });

  it("undo reverses only what the mute changed and clears the record", async () => {
    mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
    const { result } = renderActions({
      threads: [createThread(["INBOX"])],
    });
    await act(() => result.current.mute(["thread"]));
    mail.client.submitConversations.mockClear();
    await act(() => result.current.undo());
    // Already read, so undo leaves it read.
    expect(changes()).toEqual([
      { kind: "unarchive" },
      {
        kind: "set_membership",
        membership: "label",
        id: "Label_m",
        present: false,
      },
    ]);
    expect(muteActions.setThreadsMutedAction).toHaveBeenLastCalledWith(
      "account",
      { threadIds: ["thread"], muted: false },
    );
  });

  it("muting a conversation already done leaves it done on undo", async () => {
    mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
    const { result } = renderActions({ threads: [createThread([])] });
    await act(() => result.current.mute(["thread"]));
    mail.client.submitConversations.mockClear();
    await act(() => result.current.undo());
    expect(changes()).toEqual([
      {
        kind: "set_membership",
        membership: "label",
        id: "Label_m",
        present: false,
      },
    ]);
  });

  it("unmutes by taking the label off without moving the conversation", async () => {
    const { result } = renderActions({
      threads: [createThread(["Label_m"])],
    });
    await act(() => result.current.unmute(["thread"]));
    expect(changes()).toEqual([
      {
        kind: "set_membership",
        membership: "label",
        id: "Label_m",
        present: false,
      },
    ]);
    expect(muteActions.setThreadsMutedAction).toHaveBeenCalledWith("account", {
      threadIds: ["thread"],
      muted: false,
    });
    expect(notifications.error).not.toHaveBeenCalled();
  });

  it("says so when the label can't be reached and changes nothing", async () => {
    muteActions.getMutedLabelAction.mockResolvedValue({ serverError: "x" });
    const { result } = renderActions();
    let muted: string[] = ["unset"];
    await act(async () => {
      muted = await result.current.mute(["thread"]);
    });
    expect(muted).toEqual([]);
    expect(mail.client.submitConversations).not.toHaveBeenCalled();
    expect(notifications.error).toHaveBeenCalled();
  });

  const mutedCalls = () =>
    muteActions.setThreadsMutedAction.mock.calls.map(([, input]) => input);

  it("undo of a mixed mute leaves the already-muted conversation muted", async () => {
    mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
    const threads = [
      createThread(["Label_m"], "a"),
      createThread(["INBOX", "UNREAD"], "b"),
    ];
    const { result } = renderActions({ threads });
    await act(() => result.current.mute(["a", "b"]));
    expect(mutedCalls()).toEqual([{ threadIds: ["a", "b"], muted: true }]);
    muteActions.setThreadsMutedAction.mockClear();
    await act(() => result.current.undo());
    expect(mutedCalls()).toEqual([{ threadIds: ["b"], muted: false }]);
  });

  it("undo of a mixed unmute mutes again only what was muted", async () => {
    mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
    const threads = [createThread(["Label_m"], "a"), createThread([], "b")];
    const { result } = renderActions({ threads });
    await act(() => result.current.unmute(["a", "b"]));
    muteActions.setThreadsMutedAction.mockClear();
    await act(() => result.current.undo());
    expect(mutedCalls()).toEqual([{ threadIds: ["a"], muted: true }]);
  });

  it("removing the Muted label unmutes, and undo mutes only labelled ones", async () => {
    mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
    const threads = [createThread(["Label_m"], "a"), createThread([], "b")];
    const { result } = renderActions({ threads });
    await act(() =>
      result.current.removeLabels(["a", "b"], ["Label_m"], {
        mutedLabelId: "Label_m",
      }),
    );
    expect(mutedCalls()).toEqual([{ threadIds: ["a", "b"], muted: false }]);
    muteActions.setThreadsMutedAction.mockClear();
    await act(() => result.current.undo());
    expect(mutedCalls()).toEqual([{ threadIds: ["a"], muted: true }]);
  });

  it("adding the Muted label from the label picker records the mute", async () => {
    mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
    const threads = [createThread(["Label_m"], "a"), createThread([], "b")];
    const { result } = renderActions({ threads });
    await act(() =>
      result.current.applyLabel(["a", "b"], "Label_m", {
        mutedLabelId: "Label_m",
      }),
    );
    expect(mutedCalls()).toEqual([{ threadIds: ["a", "b"], muted: true }]);
    muteActions.setThreadsMutedAction.mockClear();
    await act(() => result.current.undo());
    expect(mutedCalls()).toEqual([{ threadIds: ["b"], muted: false }]);
  });

  it("other labels leave the mute record alone", async () => {
    const { result } = renderActions();
    await act(() =>
      result.current.applyLabel(["thread"], "Label_x", {
        mutedLabelId: "Label_m",
      }),
    );
    await act(() =>
      result.current.removeLabels(["thread"], ["Label_x"], {
        mutedLabelId: "Label_m",
      }),
    );
    expect(muteActions.setThreadsMutedAction).not.toHaveBeenCalled();
  });

  it("refuses a selection spanning accounts", async () => {
    const threads = [
      { ...createThread(["INBOX"], "a"), account: { id: "work" } },
      { ...createThread(["INBOX"], "b"), account: { id: "home" } },
    ] as unknown as ListThread[];
    const { result } = renderActions({ threads });
    await act(() => result.current.mute(["work:a", "home:b"]));
    expect(mail.client.submitConversations).not.toHaveBeenCalled();
    expect(notifications.error).toHaveBeenCalled();
  });
});

describe("useThreadActions sender-wide changes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mail.client.getDiagnostics.mockResolvedValue({ revision: 1 });
    mail.client.submitConversations.mockResolvedValue({ status: "queued" });
    mail.client.cancelOperation.mockResolvedValue({ status: "cancelled" });
  });

  const senderTargets: ThreadActionTarget[] = [
    {
      emailAccountId: "account",
      key: "unlisted-one",
      labelIds: ["INBOX"],
      messageIds: ["m1"],
      threadId: "unlisted-one",
    },
    {
      emailAccountId: "account",
      key: "unlisted-two",
      labelIds: [],
      messageIds: ["m2"],
      threadId: "unlisted-two",
    },
  ];

  it("trashes conversations that aren't in the list, with an Undo toast", async () => {
    const { result } = renderActions();
    let trashed: string[] = [];
    await act(async () => {
      trashed = await result.current.trashThreadTargets(senderTargets);
    });

    expect(trashed).toEqual(["unlisted-one", "unlisted-two"]);
    expect(mail.client.submitConversations).toHaveBeenCalledWith(
      expect.objectContaining({
        change: { kind: "trash" },
        conversations: [
          { accountId: "account", conversationId: "unlisted-one" },
          { accountId: "account", conversationId: "unlisted-two" },
        ],
      }),
    );
    expect(toasts.toastUndo).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Deleted 2 conversations" }),
    );

    mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
    mail.client.submitConversations.mockClear();
    await act(() => result.current.undo());
    expect(mail.client.submitConversations).toHaveBeenCalledWith(
      expect.objectContaining({ change: { kind: "restore_from_trash" } }),
    );
  });

  it("marks conversations that aren't in the list done, undoable with Z", async () => {
    const { result } = renderActions();
    await act(() => result.current.archiveThreadTargets(senderTargets));

    expect(mail.client.submitConversations).toHaveBeenCalledWith(
      expect.objectContaining({ change: { kind: "archive" } }),
    );
    expect(toasts.toastUndo).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Marked 2 conversations done" }),
    );
    await act(() => result.current.undo());
    expect(mail.client.cancelOperation).toHaveBeenCalled();
  });
});

function renderActions({
  onRestore,
  threads = [createThread(["INBOX", "UNREAD"])],
}: {
  onRestore?: (targets: ThreadActionTarget[]) => void;
  threads?: ListThread[];
} = {}) {
  return renderHook(() =>
    useThreadActions({
      emailAccountId: "account",
      onRestore,
      threads,
    }),
  );
}

function createThread(labelIds: string[], id = "thread"): ListThread {
  return {
    id,
    messageIds: [`${id}-message`],
    snippet: "snippet",
    plan: undefined,
    plans: [],
    messages: [
      {
        id: `${id}-message`,
        threadId: id,
        snippet: "snippet",
        subject: "Subject",
        date: "0",
        internalDate: "0",
        labelIds,
        headers: { subject: "Subject" },
      },
    ],
  };
}
