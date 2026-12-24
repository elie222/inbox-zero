import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setActiveMailClient } from "./active-client";
import {
  draftMessageIdsForDelivery,
  lateDraftCopiesToHide,
} from "./compose-policy";
import { sendEmailToDraftContent } from "./draft-content";
import {
  clearLocalReplyDrafts,
  createReplyDraftWriter,
  dropReplyDraftDeletedFromMailbox,
  forgetReplyDraftProvider,
  getDraftSessionMessageIds,
  getReplyDraftThreadKeys,
  hydrateReplyDrafts,
  rememberReplacedDraftMessage,
  getReplyDraft,
  getReplyDraftForSession,
  getReplyDrafts,
  getReplyDraftSessionId,
  rememberProviderDraftMessage,
  subscribeToReplyDrafts,
  restoreUnsentReplyDraft,
  updateReplyDraftProviderState,
  type ReplyDraftContent,
} from "./reply-drafts";

const identity = {
  emailAccountId: "account",
  threadId: "thread",
  messageId: "parent",
};
const replyIdentity = {
  ...identity,
  messageId: getReplyDraftSessionId(identity.messageId, "reply"),
};
const content: ReplyDraftContent = {
  values: {
    to: "someone@example.com",
    subject: "Reply",
    cc: "other@example.com",
  },
  draft: {
    editableHtml: "<p>My reply</p>",
    mode: "original",
    quotedHtml: "",
    signatureHtml: "",
  },
  preservedBlocks: [
    { id: "quote", kind: "quote", html: "<p>Original</p>", collapsed: true },
  ],
  attachments: [],
};

describe("local reply drafts", () => {
  beforeEach(() => {
    clearLocalReplyDrafts();
  });

  afterEach(() => setActiveMailClient(null));

  it("does not let an old send hide a new reply in the same slot", async () => {
    const writer = createReplyDraftWriter(replyIdentity);
    await writer.save({ ...content, requestId: "first" });
    await rememberProviderDraftMessage(replyIdentity, "first", "original");
    await rememberProviderDraftMessage(replyIdentity, "first", "rotated");
    const copies = async (restored: boolean) =>
      lateDraftCopiesToHide(
        "first",
        (await getReplyDraft(replyIdentity))?.content,
        restored,
        ["original"],
      );
    expect(await copies(false)).toEqual(["rotated"]);
    expect(await copies(true)).toEqual([]);

    await writer.clear();
    const cleared = await getReplyDraft(replyIdentity);
    const next = createReplyDraftWriter(replyIdentity, cleared!.revision);
    await next.save({ ...content, requestId: "second" });
    await rememberProviderDraftMessage(replyIdentity, "second", "new-reply");
    await rememberProviderDraftMessage(replyIdentity, "first", "late");
    expect(await copies(false)).toEqual([]);
    expect(
      (await getReplyDraft(replyIdentity))?.content?.providerDraftMessageIds,
    ).toEqual(["new-reply"]);
  });

  it("lists a thread with an unsent reply until the reply is cleared", async () => {
    const writer = createReplyDraftWriter(replyIdentity);
    expect(getReplyDraftThreadKeys()).toBe("");

    await writer.save(content);
    expect(getReplyDraftThreadKeys()).toBe("account:thread");

    await writer.clear();
    expect(getReplyDraftThreadKeys()).toBe("");
  });

  it.each([
    "unchanged",
    "edited",
    "signed out",
  ])("recovers a cleared reply after late Undo only when %s", async (action) => {
    const writer = createReplyDraftWriter(replyIdentity);
    await writer.save(content);
    const recover = await writer.clear();
    expect(getReplyDraftThreadKeys()).toBe("");
    const newer = {
      ...content,
      values: { ...content.values, subject: "New reply" },
    };
    if (action === "edited")
      await createReplyDraftWriter(replyIdentity, 2).save(newer);
    if (action === "signed out") clearLocalReplyDrafts("account");
    expect(await recover?.()).toBe(action === "unchanged");
    const draft = await getReplyDraft(replyIdentity);
    if (action === "signed out") expect(draft).toBeUndefined();
    else expect(draft?.content).toEqual(action === "edited" ? newer : content);
  });

  it("keeps the opened copy and most recent saves when scheduling a long draft session", () => {
    for (let n = 1; n <= 60; n++)
      rememberReplacedDraftMessage("account", String(n - 1), String(n));
    const copies = getDraftSessionMessageIds("account", "3");
    const ids = draftMessageIdsForDelivery(copies, "3");
    expect(ids).toEqual(["3", ...copies.slice(-49)]);
    expect(copies).toHaveLength(61);
    expect(draftMessageIdsForDelivery(copies, "60")).toEqual(copies.slice(-50));
  });

  it.each([
    "handoff",
    "sign-out",
  ])("only restores a confirmed recovery for the same account after %s", async (action) => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    const writer = createReplyDraftWriter(replyIdentity);
    await writer.save(content);
    const recover = await writer.clear();
    const save = client.saveDraft.getMockImplementation()!;
    client.saveDraft.mockImplementationOnce(async (input) => {
      const saved = await save(input);
      if (action === "sign-out") clearLocalReplyDrafts("account");
      setActiveMailClient({ ...client } as never);
      return saved;
    });
    expect(await recover?.()).toBe(action === "handoff");
    expect(getReplyDraftThreadKeys()).toBe(
      action === "handoff" ? "account:thread" : "",
    );
  });

  it.each([
    "same",
    "changed",
    "missing",
  ])("checks the stored copy after a lost first-save acknowledgement (%s)", async (change) => {
    const client = createRevisionCheckingClient();
    const save = client.saveDraft.getMockImplementation()!;
    client.saveDraft.mockImplementationOnce(async (input) => {
      if (change !== "missing") await save(input);
      throw new Error("worker stopped");
    });
    setActiveMailClient(client as never);
    const writer = createReplyDraftWriter(replyIdentity);
    await writer.save(content);
    const key = { accountId: "account", draftId: replyIdentity.messageId };
    if (change === "changed")
      await client.saveDraft({
        key,
        expectedRevision: 1,
        content: { subject: "Another edit" },
      });
    setActiveMailClient({ ...client } as never);
    await writer.clear();
    const stored = await client.readDraft(key);
    if (change === "missing") expect(stored.status).toBe("missing");
    else
      expect(stored.content?.subject).toBe(
        change === "changed" ? "Another edit" : "",
      );
  });

  it("persists the original reply again after confirmed late Undo", async () => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    const writer = createReplyDraftWriter(replyIdentity);
    await writer.save(content);
    const recover = await writer.clear();
    expect(await recover?.()).toBe(true);
    expect(await recover?.()).toBe(false);
    clearLocalReplyDrafts();
    expect((await getReplyDraft(replyIdentity))?.content).toEqual(content);
  });

  it.each([
    ["timestamp", false],
    ["provider", true],
    ["unconfirmed", true],
    ["no mailbox draft", true],
    ["removed binding", true],
    ["message", false],
    ["recipient", true],
    ["session", true],
    ["attachment", true],
    ["body", true],
    ["legacy mailbox ID", true],
  ] as const)("preserves distinct edits across a conflicting clear and reload (%s)", async (change, shouldRestore) => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    const writer = createReplyDraftWriter(replyIdentity);
    const initial = {
      ...content,
      requestId: change === "legacy mailbox ID" ? undefined : "session",
      providerDraftId: change === "no mailbox draft" ? undefined : "draft",
    };
    await writer.save(initial);
    const original = client.saveDraft.mock.calls[0][0].content;
    const state = JSON.parse(String(original.clientState));
    state.updatedAt += 1;
    if (change !== "timestamp") state.providerDraftMessageIds = ["replacement"];
    if (change === "provider") state.providerDraftId = "replacement-draft";
    if (change === "unconfirmed") state.providerDraftCreationUnconfirmed = true;
    if (change === "removed binding") state.providerDraftId = undefined;
    if (change === "body") state.draft.editableHtml = "<p>Updated reply</p>";
    if (change === "recipient") state.values.bcc = "new@example.com";
    if (change === "session") state.requestId = "other";
    if (change === "attachment") state.attachments = [{ id: "file" }];
    await client.saveDraft({
      key: { accountId: "account", draftId: replyIdentity.messageId },
      expectedRevision: 1,
      content: {
        ...original,
        ...(change !== "no mailbox draft" && {
          providerDraftId: state.providerDraftId,
        }),
        clientState: JSON.stringify(state),
      },
    });
    await writer.clear();
    clearLocalReplyDrafts();
    await hydrateReplyDrafts("account");
    const restored = await getReplyDraft(replyIdentity);
    if (shouldRestore) {
      const {
        updatedAt: _time,
        writerId: _writer,
        sessionMessageId: _session,
        ...expected
      } = state;
      expect(restored?.content).toEqual(expected);
    } else expect(restored).toBeUndefined();
  });

  it("does not clear a newer reply saved by another tab while send is settling", async () => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    const writer = createReplyDraftWriter(replyIdentity);
    await writer.save(content);
    const key = { accountId: "account", draftId: replyIdentity.messageId };
    await client.saveDraft({
      key,
      expectedRevision: 1,
      content: {
        subject: "New tab",
        conversationId: replyIdentity.threadId,
        clientState: JSON.stringify({
          ...content,
          values: { ...content.values, subject: "New tab" },
          updatedAt: Date.now(),
        }),
      },
    });
    const recover = await writer.clear();
    expect(await recover?.()).toBe(false);
    expect(getReplyDraftThreadKeys()).toBe("");
    expect((await getReplyDraft(replyIdentity))?.content?.values.subject).toBe(
      "New tab",
    );
    expect((await client.readDraft(key)).content?.subject).toBe("New tab");
  });

  it.each([
    ["edit", "saved"],
    ["edit", "offline"],
    ["edit", "lost response"],
    ["discard", "lost response"],
    ["discard", "saved"],
    ["discard", "offline"],
  ])("honors a queued %s while late Undo is saving (%s)", async (action, outcome) => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    const writer = createReplyDraftWriter(replyIdentity);
    await writer.save(content);
    const recover = await writer.clear();
    const cleared = await getReplyDraft(replyIdentity);
    const next = createReplyDraftWriter(replyIdentity, cleared!.revision);
    const save = client.saveDraft.getMockImplementation()!;
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    client.saveDraft.mockImplementationOnce(async (input) => {
      started.resolve();
      await resume.promise;
      if (outcome === "offline") throw new Error("offline");
      const saved = await save(input);
      if (outcome === "lost response") throw new Error("lost response");
      return saved;
    });
    const recovery = recover!();
    await started.promise;
    const newer = {
      ...content,
      values: { ...content.values, subject: "New reply" },
    };
    const edit = action === "edit" ? next.save(newer) : next.clear();
    resume.resolve();
    const [restored] = await Promise.all([recovery, edit]);
    expect(restored).toBe(false);
    expect((await getReplyDraft(replyIdentity))?.content).toEqual(
      action === "edit" ? newer : null,
    );
    expect(client.conflicts).toBe(0);
    clearLocalReplyDrafts();
    expect((await getReplyDraft(replyIdentity))?.content).toEqual(
      action === "edit" ? newer : undefined,
    );
  });

  it.each([
    "unchanged",
    "edited",
    "resaved",
    "won first",
  ])("discards only the interrupted Undo after losing its response and first read (%s)", async (otherTab) => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    const writer = createReplyDraftWriter(replyIdentity);
    await writer.save(content);
    const recover = await writer.clear();
    const cleared = await getReplyDraft(replyIdentity);
    const next = createReplyDraftWriter(replyIdentity, cleared!.revision);
    const original = client.saveDraft.mock.calls[0][0].content;
    const save = client.saveDraft.getMockImplementation()!;
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    client.saveDraft.mockImplementationOnce(async (input) => {
      const result = await save(
        otherTab === "won first" ? { ...input, content: original } : input,
      );
      started.resolve();
      await resume.promise;
      if (
        (otherTab === "resaved" || otherTab === "edited") &&
        result.status === "saved"
      ) {
        await save({
          ...input,
          expectedRevision: result.draftRevision,
          content:
            otherTab === "edited"
              ? { ...input.content, subject: "Other tab" }
              : input.content,
        });
      }
      vi.spyOn(client, "readDraft").mockRejectedValueOnce(new Error("offline"));
      throw new Error("lost response");
    });
    const recovery = recover!();
    await started.promise;
    const discard = next.clear();
    resume.resolve();
    expect(await recovery).toBe(false);
    await discard;
    if (otherTab !== "unchanged") {
      expect(
        (await getReplyDraft(replyIdentity))?.content?.draft.editableHtml,
      ).toBe(content.draft.editableHtml);
    }

    clearLocalReplyDrafts();
    const stored = await client.readDraft({
      accountId: "account",
      draftId: replyIdentity.messageId,
    });
    if (otherTab === "unchanged") {
      expect((await getReplyDraft(replyIdentity))?.content).toBeUndefined();
      expect(stored.content?.editableHtml).toBe("");
    } else {
      expect(stored.content?.subject).toBe(
        otherTab === "edited" ? "Other tab" : content.values.subject,
      );
    }
  });

  it.each([
    "edit",
    "discard",
    "other tab",
  ])("handles %s in the same composer after a failed clear and reload", async (action) => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    const writer = createReplyDraftWriter(replyIdentity);
    await writer.save(content);
    if (action === "other tab") {
      const input = client.saveDraft.mock.calls[0][0];
      const values = { ...content.values, subject: "Other" };
      await client.saveDraft({
        ...input,
        expectedRevision: 1,
        content: {
          ...input.content,
          subject: "Other",
          clientState: JSON.stringify({ ...content, values }),
        },
      });
    }
    client.saveDraft.mockRejectedValueOnce(new Error("offline"));
    vi.spyOn(client, "readDraft").mockRejectedValueOnce(new Error("offline"));
    await expect(writer.clear()).rejects.toThrow();
    expect((await getReplyDraft(replyIdentity))?.content).toBeDefined();
    if (action === "other tab") await expect(writer.clear()).rejects.toThrow();
    if (action === "edit")
      await writer.save({
        ...content,
        values: { ...content.values, subject: "Edited" },
      });
    if (action === "discard") await writer.clear();
    clearLocalReplyDrafts();
    const stored = await getReplyDraft(replyIdentity);
    if (action === "discard") expect(stored?.content).toBeFalsy();
    else
      expect(stored?.content?.values.subject).toBe(
        action === "edit" ? "Edited" : "Other",
      );
  });

  it.each([
    "conflict",
    "other clear",
    "sent",
  ])("does not restore cleared text after %s", async (outcome) => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    const writer = createReplyDraftWriter(replyIdentity);
    await writer.save(content);
    const save = client.saveDraft.getMockImplementation()!;
    client.saveDraft.mockImplementationOnce(async (input) => {
      if (outcome === "sent") throw new Error("offline");
      await save({
        ...input,
        content: { ...input.content, clientState: undefined },
      });
      if (outcome === "conflict") {
        vi.spyOn(client, "readDraft").mockRejectedValueOnce(
          new Error("offline"),
        );
        return save(input);
      }
      throw new Error("lost response");
    });
    await expect(
      writer.clear(outcome === "sent" ? "sent" : "discard"),
    ).rejects.toThrow();
    expect((await getReplyDraft(replyIdentity))?.content).toBeFalsy();
  });

  it("keeps a committed clear hidden when the acknowledgement and read both fail", async () => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    const writer = createReplyDraftWriter(replyIdentity);
    await writer.save(content);
    const save = client.saveDraft.getMockImplementation()!;
    client.saveDraft.mockImplementationOnce(async (input) => {
      await save(input);
      throw new Error("lost response");
    });
    vi.spyOn(client, "readDraft").mockRejectedValueOnce(new Error("offline"));
    await expect(writer.clear()).rejects.toThrow();
    const local = await getReplyDraft(replyIdentity);
    expect(local?.content).toBeFalsy();
    const next = createReplyDraftWriter(replyIdentity, local?.revision);
    await next.save({ ...content, requestId: "next" });
    clearLocalReplyDrafts();
    expect((await getReplyDraft(replyIdentity))?.content?.requestId).toBe(
      "next",
    );
  });

  it("hydrates earlier compact drafts from both engine HTML fields", async () => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    await client.saveDraft({
      key: { accountId: "account", draftId: replyIdentity.messageId },
      expectedRevision: null,
      content: {
        ...content.draft,
        quotedHtml: "quote",
        clientState: JSON.stringify({
          ...content,
          draft: { mode: "original", signatureHtml: "" },
        }),
      },
    });
    const restored = await getReplyDraft(replyIdentity);
    expect(restored?.content?.draft).toEqual({
      ...content.draft,
      quotedHtml: "quote",
    });
    expect(restored?.updatedAt).toBe(0);
  });

  it.each([
    "rejected",
    "thrown",
  ])("keeps a persisted reply available for retry after a %s clear", async (outcome) => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    const writer = createReplyDraftWriter(replyIdentity);
    await writer.save(content);
    if (outcome === "thrown")
      client.saveDraft.mockRejectedValueOnce(new Error("offline"));
    else
      client.saveDraft.mockResolvedValueOnce({
        status: "rejected",
        code: "storage_unavailable",
      } as never);
    await expect(writer.clear()).rejects.toThrow();
    expect((await getReplyDraft(replyIdentity))?.content).toEqual(content);
    await writer.clear();
    clearLocalReplyDrafts();
    expect((await getReplyDraft(replyIdentity))?.content).toBeUndefined();
  });

  it("reopens a large reply after Undo without truncating the stored JSON", async () => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    const writer = createReplyDraftWriter(replyIdentity);
    const draft = {
      ...content.draft,
      editableHtml: "x".repeat(750_000),
      quotedHtml: '"'.repeat(600_000),
    };
    const preservedBlocks = [
      { id: "quote", kind: "quote" as const, html: draft.quotedHtml },
    ];
    await writer.save({ ...content, draft, preservedBlocks });
    const recover = await writer.clear();
    expect(await recover!()).toBe(true);
    clearLocalReplyDrafts();
    const reopened = await getReplyDraft(replyIdentity);
    expect(reopened?.content?.draft.editableHtml.length).toBe(750_000);
    expect(reopened?.content?.draft).toEqual(draft);
    expect(reopened?.content?.preservedBlocks).toEqual(preservedBlocks);
    for (const [input] of client.saveDraft.mock.calls) {
      expect(String(input.content.clientState).length).toBeLessThanOrEqual(
        1_000_000,
      );
    }
  });

  it("refuses oversized metadata without writing a broken snapshot", async () => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    const writer = createReplyDraftWriter(replyIdentity);
    await expect(
      writer.save({
        ...content,
        draft: { ...content.draft, signatureHtml: "x".repeat(1_000_000) },
      }),
    ).rejects.toThrow("Could not save draft");
    expect(client.saveDraft).not.toHaveBeenCalled();
  });

  it("shows a recovered reply when another tab resaves the same content before readback", async () => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    const writer = createReplyDraftWriter(replyIdentity);
    await writer.save(content);
    const original = client.saveDraft.mock.calls[0][0].content;
    const recover = await writer.clear();
    const save = client.saveDraft.getMockImplementation()!;
    client.saveDraft.mockImplementationOnce(async (input) => {
      const result = await save(input);
      if (result.status !== "saved") throw new Error("expected save");
      await save({
        ...input,
        content: original,
        expectedRevision: result.draftRevision,
      });
      throw new Error("lost response");
    });
    expect(await recover!()).toBe(true);
    expect((await getReplyDraft(replyIdentity))?.content).toEqual(content);
    expect(getReplyDraftThreadKeys()).toBe("account:thread");
  });

  it.each([
    ["older", 1000, "Queued"],
    ["same time", 2000, "Other tab"],
    ["newer", 3000, "Other tab"],
  ] as const)("checks the competing save (%s) before retrying the queued edit after Undo", async (_when, updatedAt, expected) => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    const writer = createReplyDraftWriter(replyIdentity);
    await writer.save(content);
    const recover = await writer.clear();
    const next = createReplyDraftWriter(
      replyIdentity,
      (await getReplyDraft(replyIdentity))!.revision,
    );
    const save = client.saveDraft.getMockImplementation()!;
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    client.saveDraft.mockImplementationOnce(async (input) => {
      const saved = await save(input);
      started.resolve();
      await resume.promise;
      if (saved.status !== "saved") throw new Error("expected save");
      const values = { ...content.values, subject: "Other tab" };
      await save({
        ...input,
        expectedRevision: saved.draftRevision,
        content: {
          ...input.content,
          subject: values.subject,
          providerDraftId: "mailbox",
          clientState: JSON.stringify({
            ...content,
            providerDraftId: "mailbox",
            values,
            updatedAt,
            sessionMessageId: replyIdentity.messageId,
          }),
        },
      });
      return saved;
    });
    const recovery = recover!();
    await started.promise;
    const clock = vi.spyOn(Date, "now").mockReturnValue(2000);
    const edit = next.save({
      ...content,
      values: { ...content.values, subject: "Queued" },
    });
    clock.mockRestore();
    resume.resolve();
    if (expected === "Other tab") {
      await expect(edit).rejects.toThrow("Could not save draft");
      await expect(
        next.save({
          ...content,
          values: { ...content.values, subject: "Queued" },
        }),
      ).rejects.toThrow("Could not save draft");
    } else {
      await edit;
      expect(
        (await getReplyDraft(replyIdentity))?.content?.providerDraftId,
      ).toBe("mailbox");
    }
    await recovery;
    expect((await getReplyDraft(replyIdentity))?.content?.values.subject).toBe(
      "Queued",
    );
    clearLocalReplyDrafts();
    expect((await getReplyDraft(replyIdentity))?.content?.values.subject).toBe(
      expected,
    );
  });

  it("does not retry late Undo over a newer engine draft", async () => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    const writer = createReplyDraftWriter(replyIdentity);
    await writer.save(content);
    const recover = await writer.clear();
    const key = { accountId: "account", draftId: replyIdentity.messageId };
    await client.saveDraft({
      key,
      expectedRevision: 2,
      content: { subject: "New tab" },
    });
    expect(await recover?.()).toBe(false);
    expect((await client.readDraft(key)).content?.subject).toBe("New tab");
  });

  it("tells subscribers about a new draft before its local save finishes", async () => {
    const client = createRevisionCheckingClient();
    let finishSave: () => void = () => {};
    const saveDraft = client.saveDraft.bind(client);
    client.saveDraft = vi.fn(async (input) => {
      await new Promise<void>((resolve) => {
        finishSave = resolve;
      });
      return saveDraft(input);
    }) as typeof client.saveDraft;
    setActiveMailClient(client as never);
    const listener = vi.fn();
    const unsubscribe = subscribeToReplyDrafts(listener);

    const saved = createReplyDraftWriter(replyIdentity).save(content);
    try {
      await vi.waitFor(() => expect(listener).toHaveBeenCalled());
      expect(getReplyDraftThreadKeys()).toBe("account:thread");
    } finally {
      finishSave();
      await saved;
      unsubscribe();
    }
  });

  it("lists threads with drafts saved on this device before they're opened", async () => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    await createReplyDraftWriter(replyIdentity).save(content);
    await createReplyDraftWriter({
      ...replyIdentity,
      threadId: "other-thread",
      messageId: "other-parent:reply",
    }).save(content);
    await client.saveDraft({
      key: { accountId: "account", draftId: "send-operation" },
      expectedRevision: null,
      content: sendEmailToDraftContent(
        { ...content.values, messageHtml: "<p>Sending</p>" },
        "sending-thread",
      ),
    });
    const discarded = createReplyDraftWriter({
      ...replyIdentity,
      threadId: "discarded-thread",
      messageId: "discarded-parent:reply",
    });
    await discarded.save(content);
    await discarded.clear();
    clearLocalReplyDrafts();
    expect(getReplyDraftThreadKeys()).toBe("");
    const listener = vi.fn();
    const unsubscribe = subscribeToReplyDrafts(listener);

    await hydrateReplyDrafts("account");
    unsubscribe();

    expect(getReplyDraftThreadKeys()).toBe(
      "account:other-thread\naccount:thread",
    );
    expect(listener).toHaveBeenCalled();
    expect((await getReplyDraft(replyIdentity))?.content).toEqual(content);
  });

  it("hydrates a draft under its full session id when that's longer than the engine's key", async () => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    const longIdentity = {
      ...identity,
      messageId: getReplyDraftSessionId(
        `<${"x".repeat(200)}@example.com>`,
        "reply",
      ),
    };
    await createReplyDraftWriter(longIdentity).save(content);
    clearLocalReplyDrafts();

    await hydrateReplyDrafts("account");
    expect(getReplyDraftThreadKeys()).toBe("account:thread");
    const draft = await getReplyDraft(longIdentity);
    await createReplyDraftWriter(longIdentity, draft?.revision).clear();

    expect(getReplyDraftThreadKeys()).toBe("");
  });

  it("leaves a draft from before reply sessions for its thread to migrate", async () => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    await createReplyDraftWriter(identity).save(content);
    clearLocalReplyDrafts();

    await hydrateReplyDrafts("account");

    expect(getReplyDraftThreadKeys()).toBe("");
  });

  it("ignores a draft read from a client that was replaced meanwhile", async () => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    await createReplyDraftWriter(replyIdentity).save(content);
    clearLocalReplyDrafts();
    const listDrafts = client.listDrafts.bind(client);
    client.listDrafts = vi.fn(async (accountId: string) => {
      setActiveMailClient(createRevisionCheckingClient() as never);
      return listDrafts(accountId);
    }) as typeof client.listDrafts;

    await hydrateReplyDrafts("account");

    expect(getReplyDraftThreadKeys()).toBe("");
  });

  it("keeps the draft in memory over the stored copy when hydrating", async () => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    const writer = createReplyDraftWriter(replyIdentity);
    await writer.save(content);
    const edited = {
      ...content,
      values: { ...content.values, subject: "New" },
    };
    client.saveDraft.mockImplementationOnce(async () => ({
      status: "rejected" as const,
      code: "storage_unavailable" as const,
    }));
    await writer.save(edited);

    await hydrateReplyDrafts("account");

    expect((await getReplyDraft(replyIdentity))?.content).toEqual(edited);
  });

  it("doesn't hydrate drafts for an account cleared during the read", async () => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    await createReplyDraftWriter(replyIdentity).save(content);
    clearLocalReplyDrafts();
    const listDrafts = client.listDrafts.bind(client);
    client.listDrafts = async (accountId: string) => {
      const listed = await listDrafts(accountId);
      clearLocalReplyDrafts("account");
      return listed;
    };

    await hydrateReplyDrafts("account");

    expect(getReplyDraftThreadKeys()).toBe("");
  });

  it("loads saved reply and forward sessions when a thread opens", async () => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    for (const mode of ["reply", "forward"] as const) {
      await createReplyDraftWriter({
        ...identity,
        messageId: getReplyDraftSessionId(identity.messageId, mode),
      }).save({ ...content, composeMode: mode });
    }
    clearLocalReplyDrafts();
    const restored = await getReplyDrafts("account", "thread", ["parent"]);
    expect(restored.map((draft) => draft.content?.composeMode).sort()).toEqual([
      "forward",
      "reply",
    ]);
  });

  it("preserves edit times when sessions load in the opposite order", async () => {
    const clock = vi.spyOn(Date, "now");
    try {
      const client = createRevisionCheckingClient();
      setActiveMailClient(client as never);
      clock.mockReturnValue(1000);
      await createReplyDraftWriter({
        ...identity,
        messageId: "parent:forward",
      }).save({ ...content, composeMode: "forward" });
      clock.mockReturnValue(2000);
      await createReplyDraftWriter(replyIdentity).save({
        ...content,
        composeMode: "reply",
      });
      clearLocalReplyDrafts();
      clock.mockReturnValue(3000);
      const restored = await getReplyDrafts("account", "thread", ["parent"]);
      expect(
        restored
          .map(({ messageId, updatedAt }) => [messageId, updatedAt])
          .sort(),
      ).toEqual([
        ["parent:forward", 1000],
        ["parent:reply", 2000],
      ]);
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    "reply",
    "forward",
  ] as const)("migrates legacy %s drafts on thread lookup and persists the migration", async (mode) => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    await createReplyDraftWriter(identity).save({
      ...content,
      composeMode: mode,
    });
    clearLocalReplyDrafts();
    for (let reload = 0; reload < 2; reload += 1) {
      const listed = await getReplyDrafts("account", "thread", ["parent"]);
      expect(listed.map((draft) => draft.messageId)).toEqual([
        `parent:${mode}`,
      ]);
      expect((await getReplyDraft(identity))?.content ?? null).toBeNull();
      clearLocalReplyDrafts();
    }
  });

  it("keeps the persisted legacy draft when saving its migration fails", async () => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    await createReplyDraftWriter(identity).save({
      ...content,
      composeMode: "reply",
    });
    clearLocalReplyDrafts();
    client.saveDraft.mockRejectedValueOnce(new Error("Storage unavailable"));
    await getReplyDrafts("account", "thread", ["parent"]);
    clearLocalReplyDrafts();
    expect((await getReplyDraft(identity))?.content).toMatchObject({
      composeMode: "reply",
    });
  });

  it("does not list mailbox-owned sessions as local replies on other messages", async () => {
    await createReplyDraftWriter({
      ...identity,
      messageId: "mailbox-copy:reply",
    }).save({
      ...content,
      providerDraftMessageIds: ["mailbox-copy"],
    });
    expect(await getReplyDrafts("account", "thread", ["parent"])).toEqual([]);
    expect(await getReplyDrafts("account", "thread", [])).toEqual([]);
  });

  it.each([
    "edit",
    "discard",
  ])("preserves a newer %s while an engine read is pending", async (action) => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    await createReplyDraftWriter(replyIdentity).save(content);
    clearLocalReplyDrafts();
    const snapshot = await client.readDraft({
      accountId: "account",
      draftId: replyIdentity.messageId,
    });
    let resolveRead!: (value: typeof snapshot) => void;
    const delayedRead = new Promise<typeof snapshot>((resolve) => {
      resolveRead = resolve;
    });
    const readDraft = vi.spyOn(client, "readDraft");
    readDraft.mockReturnValueOnce(delayedRead);
    const loading = getReplyDraft(replyIdentity);
    await vi.waitFor(() => expect(readDraft).toHaveBeenCalled());
    const writer = createReplyDraftWriter(replyIdentity);
    const newer = {
      ...content,
      values: { ...content.values, subject: "New edits" },
    };
    if (action === "discard") await writer.clear();
    else await writer.save(newer);
    resolveRead(snapshot);
    const restored = await loading;
    expect(restored?.content).toEqual(action === "discard" ? null : newer);
    expect((await getReplyDraft(replyIdentity))?.content).toEqual(
      restored?.content,
    );
  });

  it("publishes mailbox copies and keeps them across subsequent composer saves", async () => {
    const writer = createReplyDraftWriter(replyIdentity);
    const initial = {
      ...content,
      requestId: "compose-1",
      providerDraftId: "provider-1",
    };
    await writer.save(initial);
    const snapshots: string[][] = [];
    const unsubscribe = subscribeToReplyDrafts(() => {
      getReplyDrafts("account", "thread").then((drafts) => {
        snapshots.push(drafts[0]?.content?.providerDraftMessageIds ?? []);
      });
    });
    try {
      await rememberProviderDraftMessage(replyIdentity, "compose-1", "copy-1");
      await writer.save(initial);
      await rememberProviderDraftMessage(replyIdentity, "compose-1", "copy-2");
      await writer.save(initial);
      expect(snapshots).toContainEqual(["copy-1"]);
      expect(snapshots).toContainEqual(["copy-1", "copy-2"]);
      expect(
        (await getReplyDraft(replyIdentity))?.content?.providerDraftMessageIds,
      ).toEqual(["copy-1", "copy-2"]);
    } finally {
      unsubscribe();
    }
  });

  it("keeps the provider reference when a reopened writer saves newer content", async () => {
    const original = { ...content, requestId: "compose-1" };
    await createReplyDraftWriter(identity).save(original);
    const reopened = createReplyDraftWriter(identity, 1);
    expect(
      await updateReplyDraftProviderState(identity, "compose-1"),
    ).toBeUndefined();
    await updateReplyDraftProviderState(identity, "compose-1", "provider-1");
    await reopened.save({
      ...original,
      values: { ...original.values, subject: "New edit" },
    });
    expect((await getReplyDraft(identity))?.content).toMatchObject({
      providerDraftId: "provider-1",
      providerDraftCreationUnconfirmed: false,
      values: { subject: "New edit" },
    });
  });

  it("persists the provider draft id so reload can discard or send it", async () => {
    const { setActiveMailClient } = await import("./active-client");
    const drafts = new Map<
      string,
      { revision: number; content: Record<string, unknown> }
    >();
    setActiveMailClient({
      async saveDraft(input) {
        const next = (drafts.get(input.key.draftId)?.revision ?? 0) + 1;
        drafts.set(input.key.draftId, {
          revision: next,
          content: input.content,
        });
        return {
          status: "saved" as const,
          draftRevision: next,
          revision: { databaseEpoch: "e", sequence: next },
        };
      },
      async readDraft(key) {
        const stored = drafts.get(key.draftId);
        if (!stored) return { status: "missing" as const };
        return {
          status: "found" as const,
          draftRevision: stored.revision,
          content: stored.content as never,
        };
      },
    } as never);
    await createReplyDraftWriter(identity).save({
      ...content,
      requestId: "compose-1",
    });
    await updateReplyDraftProviderState(identity, "compose-1", "provider-1");
    expect(drafts.get("parent")?.content.providerDraftId).toBe("provider-1");
    expect(
      JSON.parse(String(drafts.get("parent")?.content.clientState))
        .providerDraftId,
    ).toBe("provider-1");
    setActiveMailClient(null);
  });

  it("retries an unconfirmed creation but does not revive a discarded compose", async () => {
    const writer = createReplyDraftWriter(identity);
    await writer.save({ ...content, requestId: "compose-1" });
    await updateReplyDraftProviderState(identity, "compose-1");
    await expect(
      updateReplyDraftProviderState(identity, "compose-1"),
    ).resolves.toBeUndefined();
    await updateReplyDraftProviderState(identity, "compose-1", "provider-1");
    expect((await getReplyDraft(identity))?.content).toMatchObject({
      providerDraftId: "provider-1",
      providerDraftCreationUnconfirmed: false,
    });
    await writer.clear();
    await expect(
      updateReplyDraftProviderState(identity, "compose-1"),
    ).rejects.toThrow("This draft changed. Reopen the composer.");
    expect((await getReplyDraft(identity))?.content).toBeNull();
  });

  it("migrates a legacy identity onto the session key", async () => {
    await createReplyDraftWriter(identity).save({
      ...content,
      values: {
        ...content.values,
        replyToEmail: {
          threadId: "thread",
          headerMessageId: "<id>",
          messageId: "parent",
        },
      },
    });
    const migrated = await getReplyDraftForSession(
      replyIdentity,
      identity,
      "reply",
    );
    expect(migrated?.messageId).toBe(replyIdentity.messageId);
    expect((await getReplyDraft(identity))?.content).toBeNull();
    expect(await getReplyDrafts("account", "thread")).toHaveLength(1);
  });

  it("clears drafts for one account without touching another", async () => {
    await createReplyDraftWriter(identity).save(content);
    await createReplyDraftWriter({
      ...identity,
      emailAccountId: "other",
    }).save(content);
    clearLocalReplyDrafts("account");
    expect(await getReplyDraft(identity)).toBeUndefined();
    expect(
      await getReplyDraft({ ...identity, emailAccountId: "other" }),
    ).toMatchObject({ emailAccountId: "other" });
  });

  it("restores a compose draft from the engine after memory is cleared", async () => {
    const { setActiveMailClient } = await import("./active-client");
    const drafts = new Map<
      string,
      { revision: number; content: Record<string, unknown> }
    >();
    setActiveMailClient({
      async saveDraft(input) {
        const next = (drafts.get(input.key.draftId)?.revision ?? 0) + 1;
        drafts.set(input.key.draftId, {
          revision: next,
          content: input.content,
        });
        return {
          status: "saved" as const,
          draftRevision: next,
          revision: { databaseEpoch: "e", sequence: next },
        };
      },
      async readDraft(key) {
        const stored = drafts.get(key.draftId);
        if (!stored) return { status: "missing" as const };
        return {
          status: "found" as const,
          draftRevision: stored.revision,
          content: stored.content as never,
        };
      },
    } as never);
    await createReplyDraftWriter({
      ...identity,
      messageId: "compose:new-message",
    }).save({
      ...content,
      values: { ...content.values, subject: "Mailbox draft example" },
    });
    clearLocalReplyDrafts();
    expect(
      (
        await getReplyDraft({
          ...identity,
          messageId: "compose:new-message",
        })
      )?.content?.values.subject,
    ).toBe("Mailbox draft example");
    setActiveMailClient(null);
  });

  it("lets a replacement composer discard after the departing form flushes", async () => {
    const original = { ...content, requestId: "compose-session" };
    const first = createReplyDraftWriter(identity);
    await first.save(original);
    const remounted = createReplyDraftWriter(identity, 1);
    await first.save(original);
    await remounted.clear();
    expect((await getReplyDraft(identity))?.content).toBeNull();
  });

  it("serializes overlapping saves from replacement composers", async () => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    const original = { ...content, requestId: "compose-session" };
    const first = createReplyDraftWriter(identity);
    await first.save(original);
    const replacement = createReplyDraftWriter(identity, 1);
    const saveDraft = client.saveDraft.bind(client);
    let finishSave!: () => void;
    client.saveDraft.mockImplementationOnce(async (input) => {
      await new Promise<void>((resolve) => {
        finishSave = resolve;
      });
      return saveDraft(input);
    });
    const departing = first.save(original);
    await vi.waitFor(() => expect(finishSave).toBeDefined());
    const edited = {
      ...original,
      draft: { ...original.draft, editableHtml: "<p>Latest edits</p>" },
    };
    const continued = replacement.save(edited);
    finishSave();
    await Promise.all([departing, continued]);
    expect((await getReplyDraft(identity))?.content).toEqual(edited);
    expect(
      (await client.readDraft({ accountId: "account", draftId: "parent" }))
        .content?.editableHtml,
    ).toBe("<p>Latest edits</p>");
    expect(client.conflicts).toBe(0);
  });

  it("invalidates older writers when discarding an already-empty draft", async () => {
    const first = createReplyDraftWriter(identity);
    await first.clear();
    const empty = await getReplyDraft(identity);
    const stale = createReplyDraftWriter(identity, empty?.revision);
    await createReplyDraftWriter(identity, empty?.revision).clear();

    await expect(stale.save(content)).rejects.toThrow();
    expect((await getReplyDraft(identity))?.content).toBeNull();
  });

  it("protects newer edits when two composers share a request id", async () => {
    const original = { ...content, requestId: "compose-session" };
    const first = createReplyDraftWriter(identity);
    await first.save(original);
    const stale = createReplyDraftWriter(identity, 1);
    const edited = {
      ...original,
      values: { ...original.values, subject: "Newer" },
    };
    await first.save(edited);

    await expect(stale.save(original)).rejects.toThrow();
    expect((await getReplyDraft(identity))?.content).toEqual(edited);
  });

  it("does not let a stale composer overwrite a different session or revive a discard", async () => {
    const first = createReplyDraftWriter(identity);
    const stale = createReplyDraftWriter(identity);
    await first.save({ ...content, requestId: "new-session" });
    await expect(
      stale.save({ ...content, requestId: "old-session" }),
    ).rejects.toThrow();
    await first.clear();
    await expect(
      stale.save({ ...content, requestId: "new-session" }),
    ).rejects.toThrow();
    expect((await getReplyDraft(identity))?.content).toBeNull();
  });

  it.each([
    "clear",
    "undo",
    "copy",
    "remove",
  ])("persists the next operation after a lost %s acknowledgement", async (step) => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    const writer = createReplyDraftWriter(replyIdentity);
    await writer.save({
      ...content,
      requestId: "request",
      providerDraftId: "provider",
    });
    const save = client.saveDraft.getMockImplementation()!;
    const loseResponse = () =>
      client.saveDraft.mockImplementationOnce(async (input) => {
        await save(input);
        throw new Error("lost response");
      });
    if (step === "clear") {
      loseResponse();
      await writer.clear();
      const next = createReplyDraftWriter(
        replyIdentity,
        (await getReplyDraft(replyIdentity))!.revision,
      );
      await next.save({ ...content, requestId: "next" });
    } else {
      if (step === "undo") {
        const recover = await writer.clear();
        loseResponse();
        vi.spyOn(client, "readDraft").mockRejectedValueOnce(
          new Error("offline"),
        );
        expect(await recover!()).toBe(true);
      } else {
        loseResponse();
        await rememberProviderDraftMessage(replyIdentity, "request", "A");
      }
      if (step === "remove")
        await forgetReplyDraftProvider(replyIdentity, "provider");
      else await rememberProviderDraftMessage(replyIdentity, "request", "B");
    }
    clearLocalReplyDrafts();
    const restored = (await getReplyDraft(replyIdentity))?.content;
    expect(restored?.requestId).toBe(step === "clear" ? "next" : "request");
    if (step === "remove") expect(restored?.providerDraftId).toBeUndefined();
    if (step === "copy")
      expect(restored?.providerDraftMessageIds).toEqual(["A", "B"]);
    if (step === "undo")
      expect(restored?.providerDraftMessageIds).toEqual(["B"]);
  });

  it("recreates a missing reply row and saves subsequent edits", async () => {
    const writer = createReplyDraftWriter(replyIdentity);
    setActiveMailClient(createRevisionCheckingClient() as never);
    await writer.save(content);
    const empty = createRevisionCheckingClient();
    setActiveMailClient(empty as never);
    for (const subject of ["New", "Latest"]) {
      await writer.save({ ...content, values: { ...content.values, subject } });
      const stored = await empty.readDraft({
        accountId: "account",
        draftId: replyIdentity.messageId,
      });
      expect(stored.content?.subject).toBe(subject);
    }
    expect(empty.conflicts).toBe(1);
  });

  it("saves edits after the first save without a revision conflict", async () => {
    const { setActiveMailClient } = await import("./active-client");
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    const writer = createReplyDraftWriter(identity);

    await writer.save(content);
    await writer.save({
      ...content,
      draft: { ...content.draft, editableHtml: "<p>My reply, edited</p>" },
    });

    expect(client.conflicts).toBe(0);
    expect(client.saveDraft).toHaveBeenCalledTimes(2);
    expect(
      (await client.readDraft({ accountId: "account", draftId: "parent" }))
        .content?.editableHtml,
    ).toBe("<p>My reply, edited</p>");
    setActiveMailClient(null);
  });

  it("saves a draft restored from the engine without a revision conflict", async () => {
    const { setActiveMailClient } = await import("./active-client");
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    await createReplyDraftWriter(identity).save(content);
    clearLocalReplyDrafts();

    const restored = await getReplyDraft(identity);
    await createReplyDraftWriter(identity, restored?.revision).save({
      ...content,
      draft: { ...content.draft, editableHtml: "<p>Continued</p>" },
    });

    expect(client.conflicts).toBe(0);
    expect(client.saveDraft).toHaveBeenCalledTimes(2);
    setActiveMailClient(null);
  });

  it.each([
    ["one account", "account"],
    ["every account", undefined],
  ])("does not restore a draft read while %s was being cleared", async (_, clearedAccount) => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    await createReplyDraftWriter(replyIdentity).save(content);
    clearLocalReplyDrafts();
    const readDraft = client.readDraft;
    client.readDraft = async (key) => {
      const result = await readDraft(key);
      clearLocalReplyDrafts(clearedAccount);
      return result;
    };

    expect(
      await getReplyDrafts("account", "thread", [identity.messageId]),
    ).toEqual([]);
  });

  it("lists a draft's saved copies with the newest last", () => {
    rememberReplacedDraftMessage("account", "copy-a", "copy-b");
    rememberReplacedDraftMessage("account", "copy-b", "copy-c");

    expect(getDraftSessionMessageIds("account", "copy-c").at(-1)).toBe(
      "copy-c",
    );
  });

  it("lists a thread's reply drafts saved before a reload", async () => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    await createReplyDraftWriter(replyIdentity).save({
      ...content,
      composeMode: "reply",
    });
    clearLocalReplyDrafts();

    const listed = await getReplyDrafts("account", "thread", [
      "earlier",
      identity.messageId,
    ]);

    expect(listed).toMatchObject([
      {
        messageId: replyIdentity.messageId,
        content: { draft: { editableHtml: "<p>My reply</p>" } },
      },
    ]);
  });

  it("copies a cancelled send draft into the reply composer session", async () => {
    const { setActiveMailClient } = await import("./active-client");
    setActiveMailClient({
      async readDraft() {
        return {
          status: "found" as const,
          draftRevision: 1,
          content: {
            to: ["leslie@example.com"],
            cc: [],
            bcc: [],
            subject: "Re: Reply Workflow Message",
            editableHtml:
              "<p>I can review the updated proposal on Thursday.</p>",
            quotedHtml: "",
          },
        };
      },
      async saveDraft() {
        return {
          status: "saved" as const,
          draftRevision: 1,
          revision: { databaseEpoch: "e", sequence: 1 },
        };
      },
    } as never);
    await createReplyDraftWriter(replyIdentity).save(content);
    await restoreUnsentReplyDraft({
      emailAccountId: "account",
      threadId: "thread",
      messageId: "parent",
      operationId: "send-1",
    });
    expect(
      (await getReplyDraft(replyIdentity))?.content?.draft.editableHtml,
    ).toBe("<p>I can review the updated proposal on Thursday.</p>");
    setActiveMailClient(null);
  });

  it("reopens an undone reply on its mailbox draft with its files listed", async () => {
    const { setActiveMailClient } = await import("./active-client");
    const file = {
      id: "local-1",
      filename: "report.pdf",
      mimeType: "application/pdf",
      size: 1200,
      disposition: "attachment" as const,
      draftAttachmentId: "file-1",
    };
    const sent = sendEmailToDraftContent(
      {
        to: "leslie@example.com",
        subject: "Re: Reply Workflow Message",
        messageHtml: "<p>Report attached.</p>",
        providerDraftId: "provider-draft-1",
      },
      "thread",
      ["draft-message-1"],
      [file],
    );
    setActiveMailClient({
      async readDraft() {
        return { status: "found" as const, draftRevision: 1, content: sent };
      },
      async saveDraft() {
        return {
          status: "saved" as const,
          draftRevision: 1,
          revision: { databaseEpoch: "e", sequence: 1 },
        };
      },
    } as never);
    await restoreUnsentReplyDraft({
      emailAccountId: "account",
      threadId: "thread",
      messageId: "parent",
      operationId: "send-1",
    });
    expect((await getReplyDraft(replyIdentity))?.content).toMatchObject({
      providerDraftId: "provider-draft-1",
      providerDraftMessageIds: ["draft-message-1"],
      attachments: [file],
    });
    setActiveMailClient(null);
  });

  it("restores through an explicit mail client when the active client is missing", async () => {
    const { setActiveMailClient } = await import("./active-client");
    setActiveMailClient(null);
    const client = {
      async readDraft() {
        return {
          status: "found" as const,
          draftRevision: 1,
          content: {
            to: ["leslie@example.com"],
            cc: [],
            bcc: [],
            subject: "Re: Reply Workflow Message",
            editableHtml:
              "<p>I can review the updated proposal on Thursday.</p>",
            quotedHtml: "",
          },
        };
      },
      async saveDraft() {
        return {
          status: "saved" as const,
          draftRevision: 1,
          revision: { databaseEpoch: "e", sequence: 1 },
        };
      },
    };
    await restoreUnsentReplyDraft({
      client: client as never,
      emailAccountId: "account",
      threadId: "thread",
      messageId: "parent",
      operationId: "send-1",
    });
    expect(
      (await getReplyDraft(replyIdentity))?.content?.draft.editableHtml,
    ).toBe("<p>I can review the updated proposal on Thursday.</p>");
  });

  it("throws when there is no mail client to restore from", async () => {
    const { setActiveMailClient } = await import("./active-client");
    setActiveMailClient(null);
    await expect(
      restoreUnsentReplyDraft({
        emailAccountId: "account",
        threadId: "thread",
        messageId: "parent",
        operationId: "send-1",
      }),
    ).rejects.toThrow(/still starting/);
  });

  it("throws when the queued send draft is missing", async () => {
    const { setActiveMailClient } = await import("./active-client");
    setActiveMailClient({
      async readDraft() {
        return { status: "missing" as const };
      },
    } as never);
    await expect(
      restoreUnsentReplyDraft({
        emailAccountId: "account",
        threadId: "thread",
        messageId: "parent",
        operationId: "send-1",
      }),
    ).rejects.toThrow(/no longer on this device/);
    setActiveMailClient(null);
  });
});

describe("drafts deleted from the mailbox", () => {
  beforeEach(() => {
    clearLocalReplyDrafts();
  });
  afterEach(() => {
    setActiveMailClient(null);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("opens the composer blank once the mailbox draft is deleted", async () => {
    await saveDraftWithProvider();
    stubMailboxDraftLookup(false);

    const stored = await getReplyDraft(identity);
    const dropped = await dropReplyDraftDeletedFromMailbox(stored);

    expect(dropped?.content).toBeNull();
    expect((await getReplyDraft(identity))?.content).toBeNull();
  });

  it("keeps saving what the user writes next into the emptied draft", async () => {
    await saveDraftWithProvider();
    stubMailboxDraftLookup(false);

    const dropped = await dropReplyDraftDeletedFromMailbox(
      await getReplyDraft(identity),
    );
    await createReplyDraftWriter(identity, dropped?.revision).save({
      ...content,
      requestId: "compose-2",
    });

    expect((await getReplyDraft(identity))?.content).toMatchObject({
      requestId: "compose-2",
    });
  });

  it("clears durable deleted drafts and saves the next compose after reopening", async () => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    await saveDraftWithProvider();
    stubMailboxDraftLookup(false);

    const dropped = await dropReplyDraftDeletedFromMailbox(
      await getReplyDraft(identity),
    );
    expect(dropped?.content).toBeNull();
    clearLocalReplyDrafts();
    expect(await getReplyDraft(identity)).toBeUndefined();
    await createReplyDraftWriter(identity).save({
      ...content,
      requestId: "compose-2",
    });
    expect(
      (
        await client.readDraft({
          accountId: "account",
          draftId: identity.messageId,
        })
      ).content?.subject,
    ).toBe(content.values.subject);
  });

  it("keeps the draft when durable cleanup fails", async () => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    await saveDraftWithProvider();
    const stored = await getReplyDraft(identity);
    stubMailboxDraftLookup(false);
    client.saveDraft.mockRejectedValueOnce(new Error("Storage unavailable"));

    expect(await dropReplyDraftDeletedFromMailbox(stored)).toBe(stored);
    expect(
      (
        await client.readDraft({
          accountId: "account",
          draftId: identity.messageId,
        })
      ).content?.subject,
    ).toBe(content.values.subject);
  });

  it("preserves newer durable edits made before the mailbox lookup completes", async () => {
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    await saveDraftWithProvider();
    const stored = await getReplyDraft(identity);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () => {
        const current = await client.readDraft({
          accountId: "account",
          draftId: identity.messageId,
        });
        const newer = {
          ...content,
          requestId: "compose-2",
          providerDraftId: "provider-2",
          values: { ...content.values, subject: "Newer edits" },
        };
        await client.saveDraft({
          key: { accountId: "account", draftId: identity.messageId },
          expectedRevision: current.draftRevision ?? null,
          content: {
            ...current.content,
            subject: newer.values.subject,
            clientState: JSON.stringify(newer),
            providerDraftId: newer.providerDraftId,
          },
        });
        return { status: 404, json: async () => ({ code: "DRAFT_NOT_FOUND" }) };
      }),
    );

    const reconciled = await dropReplyDraftDeletedFromMailbox(stored);

    expect(reconciled?.content?.values.subject).toBe("Newer edits");
    expect(
      (
        await client.readDraft({
          accountId: "account",
          draftId: identity.messageId,
        })
      ).content?.subject,
    ).toBe("Newer edits");
  });

  it("preserves local edits made while the mailbox lookup is pending", async () => {
    await saveDraftWithProvider();
    const stored = await getReplyDraft(identity);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () => {
        await createReplyDraftWriter(identity, stored?.revision).save({
          ...content,
          requestId: "compose-2",
        });
        return { status: 404, json: async () => ({ code: "DRAFT_NOT_FOUND" }) };
      }),
    );

    expect(
      (await dropReplyDraftDeletedFromMailbox(stored))?.content,
    ).toMatchObject({ requestId: "compose-2" });
  });

  it("preserves the draft when the lookup is unauthorized or fails", async () => {
    await saveDraftWithProvider();
    const stored = await getReplyDraft(identity);
    for (const status of [401, 403, 500]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ status }));
      expect(await dropReplyDraftDeletedFromMailbox(stored)).toBe(stored);
    }
  });

  it("keeps the draft when a 404 does not confirm draft deletion", async () => {
    await saveDraftWithProvider();
    const stored = await getReplyDraft(identity);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        status: 404,
        json: async () => ({
          error: "Email account not found",
          isKnownError: true,
        }),
      }),
    );

    expect(await dropReplyDraftDeletedFromMailbox(stored)).toBe(stored);
    expect((await getReplyDraft(identity))?.content).toBe(stored?.content);
  });

  it("keeps the draft while the mailbox copy is still there", async () => {
    await saveDraftWithProvider();
    stubMailboxDraftLookup(true);

    const stored = await getReplyDraft(identity);
    expect(await dropReplyDraftDeletedFromMailbox(stored)).toBe(stored);
    expect((await getReplyDraft(identity))?.content).toMatchObject({
      providerDraftId: "provider-1",
    });
  });

  it("keeps the draft when the mailbox cannot be reached", async () => {
    await saveDraftWithProvider();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));

    const stored = await getReplyDraft(identity);
    expect(await dropReplyDraftDeletedFromMailbox(stored)).toBe(stored);
    expect((await getReplyDraft(identity))?.content).toMatchObject({
      providerDraftId: "provider-1",
    });
  });

  it.each([
    "request",
    "response body",
  ])("keeps the local draft within two seconds when the mailbox %s stalls", async (phase) => {
    await saveDraftWithProvider();
    const stored = await getReplyDraft(identity);
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit) => {
        const stalled = new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
        return phase === "request"
          ? stalled
          : Promise.resolve({ status: 404, json: () => stalled });
      }),
    );
    const loaded = vi.fn();
    const loading = dropReplyDraftDeletedFromMailbox(stored).then(loaded);

    await vi.advanceTimersByTimeAsync(1999);
    expect(loaded).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(loaded).toHaveBeenCalledWith(stored);
    await loading;
    expect((await getReplyDraft(identity))?.content).toBe(stored?.content);
  });

  it("does not ask the mailbox about a draft it never reached", async () => {
    await createReplyDraftWriter(identity).save({
      ...content,
      requestId: "compose-1",
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const stored = await getReplyDraft(identity);
    expect(await dropReplyDraftDeletedFromMailbox(stored)).toBe(stored);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("drafts still saving when the page is left", () => {
  beforeEach(() => {
    vi.resetModules();
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      get length() {
        return storage.size;
      },
      key: (index: number) => [...storage.keys()][index] ?? null,
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal(
      "document",
      Object.assign(new EventTarget(), { visibilityState: "visible" }),
    );
    vi.stubGlobal("BroadcastChannel", undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it.each([
    "stored",
    "pending",
    "cleared",
  ])("rechecks the surviving draft after an unconfirmed clear (%s)", async (outcome) => {
    const engine = createRevisionCheckingClient();
    const page = await loadPage(engine);
    const writer = page.drafts.createReplyDraftWriter(replyIdentity);
    await writer.save(content);
    if (outcome !== "stored") {
      engine.saveDraft.mockRejectedValueOnce(new Error("offline"));
      await writer.save({
        ...content,
        values: { ...content.values, subject: "Latest" },
      });
      window.dispatchEvent(new Event("pagehide"));
    }
    const save = engine.saveDraft.getMockImplementation()!;
    engine.saveDraft.mockImplementationOnce(async (input) => {
      if (outcome === "cleared") await save(input);
      throw new Error("offline");
    });
    vi.spyOn(engine, "readDraft").mockRejectedValueOnce(new Error("offline"));
    await expect(writer.clear()).rejects.toThrow();
    const restored = await page.drafts.getReplyDraft(replyIdentity);
    if (outcome === "cleared") expect(restored?.content).toBeFalsy();
    else
      expect(restored?.content?.values.subject).toBe(
        outcome === "pending" ? "Latest" : "Reply",
      );
    expect(localStorage.length).toBe(0);
    if (outcome === "pending") {
      await writer.save({
        ...content,
        values: { ...content.values, subject: "Continued" },
      });
      expect(
        (await page.drafts.getReplyDraft(replyIdentity))?.content?.values
          .subject,
      ).toBe("Continued");
    }
  });

  it.each([
    "open",
    "hydrate",
    "newer",
  ])("retries only the sent revision after failed cleanup (%s)", async (mode) => {
    const engine = createRevisionCheckingClient();
    const page = await loadPage(engine);
    const writer = page.drafts.createReplyDraftWriter(replyIdentity);
    await writer.save({ ...content, requestId: "sent" });
    vi.resetModules();
    const other = await loadPage(engine);
    const opened = await other.drafts.getReplyDraft(replyIdentity);
    engine.saveDraft.mockRejectedValueOnce(new Error("offline"));
    await expect(writer.clear("sent")).rejects.toThrow();
    if (mode === "newer") {
      const next = other.drafts.createReplyDraftWriter(
        replyIdentity,
        opened?.revision,
      );
      await next.save({ ...content, requestId: "next" });
    }
    vi.resetModules();
    const reload = await loadPage(engine);
    if (mode === "hydrate") {
      await reload.drafts.hydrateReplyDrafts("account");
      expect(reload.drafts.getReplyDraftThreadKeys()).toBe("");
    }
    const restored = await reload.drafts.getReplyDraft(replyIdentity);
    if (mode === "newer") expect(restored?.content?.requestId).toBe("next");
    else expect(restored?.content).toBeFalsy();
    expect(localStorage.length).toBe(0);
    expect((await engine.listDrafts("account"))[0].content.subject).toBe(
      mode === "newer" ? "Reply" : "",
    );
  });

  it.each([
    "open",
    "hydrate",
  ])("loads the reply written during deferred cleanup (%s)", async (mode) => {
    const engine = createRevisionCheckingClient();
    const page = await loadPage(engine);
    const writer = page.drafts.createReplyDraftWriter(replyIdentity);
    await writer.save({ ...content, requestId: "sent" });
    engine.saveDraft.mockRejectedValueOnce(new Error("offline"));
    await expect(writer.clear("sent")).rejects.toThrow();
    const [row] = await engine.listDrafts("account");
    const save = engine.saveDraft.getMockImplementation()!;
    engine.saveDraft.mockImplementationOnce(async (input) => {
      const state = JSON.parse(String(row.content.clientState));
      state.values.subject = "New reply";
      await save({
        ...input,
        content: { ...row.content, clientState: JSON.stringify(state) },
      });
      return save(input);
    });
    vi.resetModules();
    const reload = await loadPage(engine);
    if (mode === "hydrate") {
      await reload.drafts.hydrateReplyDrafts("account");
      expect(reload.drafts.getReplyDraftThreadKeys()).toBe("account:thread");
    }
    expect(
      (await reload.drafts.getReplyDraft(replyIdentity))?.content?.values
        .subject,
    ).toBe("New reply");
    expect(localStorage.length).toBe(0);
  });

  it.each([
    "offline",
    "lost",
    "unreadable",
  ])("restores a late Undo after a failed sent clear (%s)", async (mode) => {
    const engine = createRevisionCheckingClient();
    const page = await loadPage(engine);
    const writer = page.drafts.createReplyDraftWriter(replyIdentity);
    await writer.save({ ...content, requestId: "sent" });
    const save = engine.saveDraft.getMockImplementation()!;
    engine.saveDraft.mockImplementationOnce(async (input) => {
      if (mode !== "offline") await save(input);
      throw new Error("offline");
    });
    vi.spyOn(engine, "readDraft").mockRejectedValueOnce(new Error("offline"));
    const failure = await writer.clear("sent").catch((error) => error);
    if (mode === "unreadable")
      vi.mocked(engine.readDraft).mockRejectedValueOnce(
        new Error("still offline"),
      );
    expect(await failure.recover()).toBe(mode !== "unreadable");
    expect(localStorage.length).toBe(mode === "unreadable" ? 1 : 0);
    vi.resetModules();
    const reload = await loadPage(engine);
    expect(
      (await reload.drafts.getReplyDraft(replyIdentity))?.content?.requestId,
    ).toBe("sent");
  });

  it("retries a late Undo when the same cleanup wins during the recovery save", async () => {
    const engine = createRevisionCheckingClient();
    const page = await loadPage(engine);
    const writer = page.drafts.createReplyDraftWriter(replyIdentity);
    await writer.save(content);
    engine.saveDraft.mockRejectedValueOnce(new Error("offline"));
    const failure = await writer.clear("sent").catch((error) => error);
    const cleanup = engine.saveDraft.mock.calls[1][0];
    const save = engine.saveDraft.getMockImplementation()!;
    engine.saveDraft.mockImplementationOnce(async (input) => {
      await save(cleanup);
      return save(input);
    });
    expect(await failure.recover()).toBe(true);
    expect(
      (await page.drafts.getReplyDraft(replyIdentity))?.content?.values.subject,
    ).toBe("Reply");
  });

  it("replaces a failed sent clear with the other tab's newer reply on hydration", async () => {
    const engine = createRevisionCheckingClient();
    const page = await loadPage(engine);
    const writer = page.drafts.createReplyDraftWriter(replyIdentity);
    await writer.save(content);
    engine.saveDraft.mockRejectedValueOnce(new Error("offline"));
    await expect(writer.clear("sent")).rejects.toThrow();
    const [row] = await engine.listDrafts("account");
    const state = JSON.parse(String(row.content.clientState));
    state.values.subject = "Updated";
    await engine.saveDraft({
      key: row.key,
      expectedRevision: 1,
      content: { ...row.content, clientState: JSON.stringify(state) },
    });
    await page.drafts.hydrateReplyDrafts("account");
    expect(
      (await page.drafts.getReplyDraft(replyIdentity))?.content?.values.subject,
    ).toBe("Updated");
  });

  it("does not resume an uncertain discard over another tab's clear", async () => {
    const engine = createRevisionCheckingClient();
    const page = await loadPage(engine);
    const writer = page.drafts.createReplyDraftWriter(replyIdentity);
    await writer.save(content);
    const save = engine.saveDraft.getMockImplementation()!;
    engine.saveDraft.mockImplementationOnce(async (input) => {
      await save({
        ...input,
        content: {
          ...input.content,
          clientState: JSON.stringify({ clearId: "foreign" }),
        },
      });
      throw new Error("offline");
    });
    vi.spyOn(engine, "readDraft").mockRejectedValueOnce(new Error("offline"));
    await expect(writer.clear()).rejects.toThrow();
    await expect(writer.save(content)).rejects.toThrow();
    expect((await engine.listDrafts("account"))[0].content.subject).toBe("");
  });

  it("keeps a cancelled outbox payload editable when another tab wins persistence", async () => {
    const engine = createRevisionCheckingClient();
    const page = await loadPage(engine);
    await engine.saveDraft({
      key: { accountId: "account", draftId: "send-1" },
      expectedRevision: null,
      content: {
        to: [],
        cc: [],
        bcc: [],
        subject: "Cancelled",
        editableHtml: "<p>Reply</p>",
        quotedHtml: "",
      },
    });
    const save = engine.saveDraft.getMockImplementation()!;
    engine.saveDraft.mockImplementationOnce(async (input) => {
      await save({
        ...input,
        content: {
          ...input.content,
          subject: "Other",
          clientState: JSON.stringify({
            ...content,
            updatedAt: Date.now() + 60_000,
          }),
        },
      });
      return save(input);
    });
    await page.drafts.restoreUnsentReplyDraft({
      ...identity,
      operationId: "send-1",
    });
    expect(
      (await page.drafts.getReplyDraft(replyIdentity))?.content?.values.subject,
    ).toBe("Cancelled");
    expect(
      (
        await engine.readDraft({
          accountId: "account",
          draftId: replyIdentity.messageId,
        })
      ).content?.subject,
    ).toBe("Other");
  });

  it("creates a missing engine row when replaying the last unsaved edit", async () => {
    const engine = createRevisionCheckingClient();
    const page = await loadPage(engine);
    const writer = page.drafts.createReplyDraftWriter(replyIdentity);
    await writer.save(content);
    engine.saveDraft.mockRejectedValueOnce(new Error("offline"));
    await writer.save({
      ...content,
      values: { ...content.values, subject: "Only copy" },
    });
    window.dispatchEvent(new Event("pagehide"));
    vi.resetModules();
    const empty = createRevisionCheckingClient();
    const reload = await loadPage(empty);
    const restored = await reload.drafts.getReplyDraft(replyIdentity);
    expect(restored?.content?.values.subject).toBe("Only copy");
    expect((await empty.listDrafts("account"))[0].content.subject).toBe(
      "Only copy",
    );
  });

  it("retains an edit when the uncertain discard ownership read fails", async () => {
    const engine = createRevisionCheckingClient();
    const page = await loadPage(engine);
    const writer = page.drafts.createReplyDraftWriter(replyIdentity);
    await writer.save(content);
    engine.saveDraft.mockRejectedValueOnce(new Error("offline"));
    vi.spyOn(engine, "readDraft").mockRejectedValue(new Error("offline"));
    await expect(writer.clear()).rejects.toThrow();
    await expect(
      writer.save({
        ...content,
        values: { ...content.values, subject: "Pending" },
      }),
    ).rejects.toThrow();
    window.dispatchEvent(new Event("pagehide"));
    expect(localStorage.length).toBe(1);
    vi.resetModules();
    const reload = await loadPage(engine);
    expect(
      (await reload.drafts.getReplyDraft(replyIdentity))?.content?.values
        .subject,
    ).toBe("Pending");
  });

  it.each([
    "cancelled",
    "succeeded",
    "verifying",
  ])("checks %s before replaying a timed-out send cleanup", async (status) => {
    const engine = Object.assign(createRevisionCheckingClient(), {
      observeOperation: vi.fn(() => ({
        getSnapshot: () => ({
          status: "ready" as const,
          revision: 1,
          data: { status },
        }),
        subscribe: () => () => {},
        close: () => {},
      })),
    });
    const page = await loadPage(engine);
    const writer = page.drafts.createReplyDraftWriter(replyIdentity);
    await writer.save(content);
    engine.saveDraft.mockRejectedValueOnce(new Error("offline"));
    await expect(writer.clear("sent", "send-1")).rejects.toThrow();
    vi.resetModules();
    const reload = await loadPage(engine);
    const restored = await reload.drafts.getReplyDraft(replyIdentity);
    expect(Boolean(restored?.content)).toBe(status === "cancelled");
    expect((await engine.listDrafts("account"))[0].content.subject).toBe(
      status === "succeeded" ? "" : "Reply",
    );
    expect(localStorage.length).toBe(status === "verifying" ? 1 : 0);
  });

  it("restores a draft in the same session when a verifying send is later cancelled", async () => {
    let operationStatus: "verifying" | "cancelled" = "verifying";
    const listeners = new Set<() => void>();
    const close = vi.fn();
    const engine = Object.assign(createRevisionCheckingClient(), {
      observeOperation: vi.fn(() => ({
        getSnapshot: () => ({
          status: "ready" as const,
          revision: 1,
          data: { status: operationStatus },
        }),
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        close,
      })),
    });
    const page = await loadPage(engine);
    const writer = page.drafts.createReplyDraftWriter(replyIdentity);
    await writer.save(content);
    engine.saveDraft.mockRejectedValueOnce(new Error("offline"));
    await expect(writer.clear("sent", "send-1")).rejects.toThrow();
    vi.resetModules();
    const reload = await loadPage(engine);
    const notified = Promise.withResolvers<void>();
    const unsubscribe = reload.drafts.subscribeToReplyDrafts(() => {
      notified.resolve();
    });
    expect(await reload.drafts.getReplyDraft(replyIdentity)).toBeUndefined();
    expect(localStorage.length).toBe(1);
    expect(close).not.toHaveBeenCalled();

    operationStatus = "cancelled";
    for (const listener of [...listeners]) listener();
    await notified.promise;
    unsubscribe();

    expect(close).toHaveBeenCalledTimes(1);
    expect(localStorage.length).toBe(0);
    expect(await reload.drafts.getReplyDraft(replyIdentity)).toMatchObject({
      content: { values: { subject: "Reply" } },
    });
  });

  it("does not clear a newer offline reply when a watched verifying send later succeeds", async () => {
    let operationStatus: "verifying" | "succeeded" = "verifying";
    const listeners = new Set<() => void>();
    const engine = Object.assign(createRevisionCheckingClient(), {
      observeOperation: vi.fn(() => ({
        getSnapshot: () => ({
          status: "ready" as const,
          revision: 1,
          data: { status: operationStatus },
        }),
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        close: vi.fn(),
      })),
    });
    const page = await loadPage(engine);
    const writer = page.drafts.createReplyDraftWriter(replyIdentity);
    await writer.save(content);
    engine.saveDraft.mockRejectedValueOnce(new Error("offline"));
    await expect(writer.clear("sent", "send-1")).rejects.toThrow();
    vi.resetModules();

    const reload = await loadPage(engine);
    expect(await reload.drafts.getReplyDraft(replyIdentity)).toBeUndefined();

    engine.saveDraft.mockRejectedValueOnce(new Error("offline"));
    const nextWriter = reload.drafts.createReplyDraftWriter(replyIdentity);
    await nextWriter.save({
      ...content,
      requestId: "new-reply",
      draft: { ...content.draft, editableHtml: "<p>New offline reply</p>" },
    });

    operationStatus = "succeeded";
    for (const listener of [...listeners]) listener();
    await Promise.resolve();

    window.dispatchEvent(new Event("pagehide"));
    vi.resetModules();
    const afterReload = await loadPage(engine);
    expect(await afterReload.drafts.getReplyDraft(replyIdentity)).toMatchObject(
      {
        content: {
          requestId: "new-reply",
          draft: { editableHtml: "<p>New offline reply</p>" },
        },
      },
    );
  });

  it("does not hang draft reads when observeOperation stays loading", async () => {
    vi.useFakeTimers();
    try {
      const engine = Object.assign(createRevisionCheckingClient(), {
        observeOperation: vi.fn(() => ({
          getSnapshot: () => ({ status: "loading" as const }),
          subscribe: () => () => {},
          close: vi.fn(),
        })),
      });
      const page = await loadPage(engine);
      const writer = page.drafts.createReplyDraftWriter(replyIdentity);
      await writer.save(content);
      engine.saveDraft.mockRejectedValueOnce(new Error("offline"));
      await expect(writer.clear("sent", "send-1")).rejects.toThrow();
      vi.resetModules();
      const reload = await loadPage(engine);
      const read = reload.drafts.getReplyDraft(replyIdentity);
      await vi.advanceTimersByTimeAsync(2000);
      expect(await read).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers Undo across reload while the failed clear is being checked", async () => {
    const engine = createRevisionCheckingClient();
    const page = await loadPage(engine);
    const writer = page.drafts.createReplyDraftWriter(replyIdentity);
    await writer.save({ ...content, requestId: "sent" });
    const save = engine.saveDraft.getMockImplementation()!;
    engine.saveDraft.mockImplementationOnce(async (input) => {
      await save(input);
      throw new Error("offline");
    });
    const read = vi
      .spyOn(engine, "readDraft")
      .mockRejectedValueOnce(new Error("offline"));
    const failure = await writer.clear("sent").catch((error) => error);
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    read.mockImplementationOnce(async (key) => {
      started.resolve();
      await resume.promise;
      return engine.readDraft(key);
    });
    const recovery = failure.recover();
    await started.promise;
    vi.resetModules();
    const reload = await loadPage(engine);
    const current = await reload.drafts.getReplyDraft(replyIdentity);
    resume.resolve();
    await recovery;
    expect(current?.content?.requestId).toBe("sent");
    expect(localStorage.length).toBe(0);
  });

  it("keeps mailbox copies added between a failed edit and an uncertain discard", async () => {
    const engine = createRevisionCheckingClient();
    const page = await loadPage(engine);
    const writer = page.drafts.createReplyDraftWriter(replyIdentity);
    const edit = {
      ...content,
      requestId: "request",
      providerDraftId: "provider",
    };
    await writer.save(edit);
    engine.saveDraft.mockRejectedValueOnce(new Error("offline"));
    await writer.save({
      ...edit,
      values: { ...edit.values, subject: "Latest" },
    });
    await page.drafts.rememberProviderDraftMessage(
      replyIdentity,
      "request",
      "copy",
    );
    engine.saveDraft.mockRejectedValueOnce(new Error("offline"));
    vi.spyOn(engine, "readDraft").mockRejectedValueOnce(new Error("offline"));
    await expect(writer.clear()).rejects.toThrow();
    const restored = await page.drafts.getReplyDraft(replyIdentity);
    expect(restored?.content?.providerDraftMessageIds).toEqual(["copy"]);
  });

  it("keeps mailbox copies saved after the page captured its backup", async () => {
    const engine = createRevisionCheckingClient();
    const page = await loadPage(engine);
    const writer = page.drafts.createReplyDraftWriter(replyIdentity);
    const edit = {
      ...content,
      requestId: "request",
      providerDraftId: "provider",
    };
    await writer.save(edit);
    engine.saveDraft.mockRejectedValueOnce(new Error("offline"));
    await writer.save({
      ...edit,
      values: { ...edit.values, subject: "Latest" },
    });
    window.dispatchEvent(new Event("pagehide"));
    await page.drafts.rememberProviderDraftMessage(
      replyIdentity,
      "request",
      "copy",
    );
    vi.resetModules();
    const reload = await loadPage(engine);
    expect(
      (await reload.drafts.getReplyDraft(replyIdentity))?.content
        ?.providerDraftMessageIds,
    ).toEqual(["copy"]);
  });

  it("keeps the refused edit for page exit until the composer discards it", async () => {
    const engine = createRevisionCheckingClient();
    const page = await loadPage(engine);
    const writer = page.drafts.createReplyDraftWriter(replyIdentity);
    await writer.save(content);
    await engine.saveDraft({
      key: { accountId: "account", draftId: replyIdentity.messageId },
      expectedRevision: 1,
      content: {
        clientState: JSON.stringify({
          ...content,
          updatedAt: Date.now() + 60_000,
        }),
      },
    });
    await expect(
      writer.save({
        ...content,
        values: { ...content.values, subject: "Local" },
      }),
    ).rejects.toThrow();
    window.dispatchEvent(new Event("pagehide"));
    expect(localStorage.length).toBe(1);
    await writer.clear();
    expect(localStorage.length).toBe(0);
  });

  it.each([
    "pending",
    "failed",
    "conflict",
  ])("keeps confirmed Undo across reload when recovery is %s", async (action) => {
    const engine = createRevisionCheckingClient();
    const page = await loadPage(engine);
    const writer = page.drafts.createReplyDraftWriter(replyIdentity);
    await writer.save(content);
    const recover = await writer.clear();
    const started = Promise.withResolvers<void>();
    engine.saveDraft.mockImplementationOnce(async () => {
      started.resolve();
      if (action === "pending") return new Promise<never>(() => {});
      throw new Error("offline");
    });
    const recovery = recover?.();
    await started.promise;
    if (action !== "pending") await recovery;
    window.dispatchEvent(new Event("pagehide"));
    expect(localStorage.length).toBe(1);
    if (action === "conflict") {
      await engine.saveDraft({
        key: { accountId: "account", draftId: replyIdentity.messageId },
        expectedRevision: 2,
        content: {
          clientState: JSON.stringify({
            ...content,
            updatedAt: 1,
            values: { subject: "New tab" },
          }),
        },
      });
    }
    vi.resetModules();
    const next = await loadPage(engine);
    const restored = await next.drafts.getReplyDraft(replyIdentity);
    expect(restored?.content?.values.subject).toBe(
      action === "conflict" ? "New tab" : "Reply",
    );
    expect(localStorage.length).toBe(0);
  });

  it.each([
    ["older", 1000],
    ["same time", 2000],
    ["newer", 3000],
  ] as const)("keeps the latest edit when Undo encounters an offline backup (%s)", async (age, updatedAt) => {
    const engine = createRevisionCheckingClient();
    const page = await loadPage(engine);
    const writer = page.drafts.createReplyDraftWriter(replyIdentity);
    const clock = vi.spyOn(Date, "now").mockReturnValue(2000);
    await writer.save(content);
    clock.mockRestore();
    const recover = await writer.clear();
    const offline = {
      ...content,
      values: { ...content.values, subject: "Offline" },
    };
    const key = `inbox-zero:unsaved-reply-draft:${JSON.stringify([replyIdentity.emailAccountId, replyIdentity.threadId, replyIdentity.messageId])}`;
    localStorage.setItem(
      key,
      JSON.stringify({
        identity: replyIdentity,
        content: offline,
        updatedAt,
        writerId: "other",
        editId: "offline",
        engineRevision: 2,
      }),
    );
    engine.saveDraft.mockRejectedValueOnce(new Error("offline"));
    await recover?.();
    window.dispatchEvent(new Event("pagehide"));
    vi.resetModules();
    const reloaded = await loadPage(engine);
    const draft = await reloaded.drafts.getReplyDraft(replyIdentity);
    expect(draft?.content?.values.subject).toBe(
      age === "older" ? "Reply" : "Offline",
    );
  });

  it.each([
    "same content",
    "provider metadata",
  ])("discards the current offline backup after %s", async (change) => {
    const page = await loadPage({
      readDraft: async () => ({ status: "missing" }),
      saveDraft: async () => {
        throw new Error("offline");
      },
    });
    const initial = { ...content, requestId: "session" };
    await page.drafts.createReplyDraftWriter(replyIdentity).save(initial);
    if (change === "same content")
      await page.drafts.createReplyDraftWriter(replyIdentity, 1).save(initial);
    else
      await page.drafts.rememberProviderDraftMessage(
        replyIdentity,
        "session",
        "message",
      );
    window.dispatchEvent(new Event("pagehide"));
    expect(localStorage.length).toBe(1);
    await page.drafts.createReplyDraftWriter(replyIdentity, 1).clear();
    window.dispatchEvent(new Event("pagehide"));
    expect(localStorage.length).toBe(0);
  });

  it("discards a predecessor's offline backup when a reopened writer flushes identical text", async () => {
    const page = await loadPage({
      saveDraft: async () => {
        throw new Error("offline");
      },
      readDraft: async () => ({ status: "missing" }),
    });
    await page.drafts.createReplyDraftWriter(replyIdentity).save(content);
    window.dispatchEvent(new Event("pagehide"));
    const reopened = page.drafts.createReplyDraftWriter(replyIdentity, 1);
    await reopened.save(content);
    await reopened.clear();
    vi.resetModules();
    const reload = await loadPage(createRevisionCheckingClient());
    expect(await reload.drafts.getReplyDraft(replyIdentity)).toBeUndefined();
  });

  it("brings back the last keystrokes after a reload cuts their save short", async () => {
    const leaving = await loadPage({
      saveDraft: () => new Promise(() => {}),
      readDraft: async () => ({ status: "missing" }),
    });
    const writer = leaving.drafts.createReplyDraftWriter(replyIdentity);
    leaving.drafts.flushReplyDraftBeforeLeaving(() => {
      writer.save({ ...content, composeMode: "reply" }).catch(() => {});
    });
    window.dispatchEvent(new Event("pagehide"));

    vi.resetModules();
    const engine = createRevisionCheckingClient();
    const reloaded = await loadPage(engine);

    expect(await reloaded.drafts.getReplyDraft(replyIdentity)).toMatchObject({
      content: { draft: { editableHtml: "<p>My reply</p>" } },
    });
    expect(
      await engine.readDraft({
        accountId: "account",
        draftId: replyIdentity.messageId,
      }),
    ).toMatchObject({ status: "found" });
    expect(localStorage.length).toBe(0);
  });

  it.each([
    1000, 2000,
  ])("keeps another tab’s save at %i over an equal or older backup", async (time) => {
    const engine = createRevisionCheckingClient();
    const leaving = await loadPage({
      saveDraft: () => new Promise(() => {}),
      readDraft: async () => ({ status: "missing" }),
    });
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    leaving.drafts
      .createReplyDraftWriter(replyIdentity)
      .save({ ...content, composeMode: "reply" })
      .catch(() => {});
    window.dispatchEvent(new Event("pagehide"));

    vi.resetModules();
    const otherTab = await loadPage(engine);
    clock.mockReturnValue(time);
    await otherTab.drafts.createReplyDraftWriter(replyIdentity).save({
      ...content,
      composeMode: "reply",
      draft: { ...content.draft, editableHtml: "<p>Newer</p>" },
    });
    clock.mockRestore();

    vi.resetModules();
    const reloaded = await loadPage(engine);
    expect(await reloaded.drafts.getReplyDraft(replyIdentity)).toMatchObject({
      content: { draft: { editableHtml: "<p>Newer</p>" } },
    });
    expect(localStorage.length).toBe(0);
  });

  it("doesn't bring back a reply another tab discarded before this one left", async () => {
    const engine = createRevisionCheckingClient();
    const leaving = await loadPage(engine);
    const writer = leaving.drafts.createReplyDraftWriter(replyIdentity);
    await writer.save({ ...content, composeMode: "reply" });
    leaving.activeClient.setActiveMailClient({
      saveDraft: () => new Promise(() => {}),
      readDraft: async () => ({ status: "missing" }),
    } as never);
    writer
      .save({ ...content, composeMode: "reply", requestId: "later" })
      .catch(() => {});

    vi.resetModules();
    const otherTab = await loadPage(engine);
    const opened = await otherTab.drafts.getReplyDraft(replyIdentity);
    await otherTab.drafts
      .createReplyDraftWriter(replyIdentity, opened?.revision)
      .clear();
    window.dispatchEvent(new Event("pagehide"));

    vi.resetModules();
    const reloaded = await loadPage(engine);
    expect(
      (await reloaded.drafts.getReplyDraft(replyIdentity))?.content ?? null,
    ).toBeNull();
    expect(localStorage.length).toBe(0);
  });

  it("keeps the last edit when the page's earlier save reached the engine after all", async () => {
    const engine = createRevisionCheckingClient();
    const leaving = await loadPage({
      ...engine,
      saveDraft: (input: Parameters<typeof engine.saveDraft>[0]) => {
        engine.saveDraft(input);
        return new Promise(() => {});
      },
    });
    const writer = leaving.drafts.createReplyDraftWriter(replyIdentity);
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    writer.save({ ...content, composeMode: "reply" }).catch(() => {});
    writer
      .save({
        ...content,
        composeMode: "reply",
        draft: { ...content.draft, editableHtml: "<p>Last edit</p>" },
      })
      .catch(() => {});
    clock.mockRestore();
    await vi.waitFor(() => expect(engine.saveDraft).toHaveBeenCalled());
    window.dispatchEvent(new Event("pagehide"));

    vi.resetModules();
    const reloaded = await loadPage(engine);

    expect(await reloaded.drafts.getReplyDraft(replyIdentity)).toMatchObject({
      content: { draft: { editableHtml: "<p>Last edit</p>" } },
    });
  });

  it("keeps the mailbox draft a recovered reply was saved as", async () => {
    const engine = createRevisionCheckingClient();
    const leaving = await loadPage(engine);
    const writer = leaving.drafts.createReplyDraftWriter(replyIdentity);
    const edit = {
      ...content,
      composeMode: "reply" as const,
      requestId: "compose-1",
    };
    await writer.save(edit);
    await leaving.drafts.updateReplyDraftProviderState(
      replyIdentity,
      "compose-1",
      "provider-1",
    );
    leaving.activeClient.setActiveMailClient({
      saveDraft: () => new Promise(() => {}),
      readDraft: async () => ({ status: "missing" }),
    } as never);
    writer.save(edit).catch(() => {});
    writer
      .save({
        ...edit,
        draft: { ...content.draft, editableHtml: "<p>Last edit</p>" },
      })
      .catch(() => {});
    window.dispatchEvent(new Event("pagehide"));

    vi.resetModules();
    const reloaded = await loadPage(engine);

    expect(await reloaded.drafts.getReplyDraft(replyIdentity)).toMatchObject({
      content: {
        providerDraftId: "provider-1",
        draft: { editableHtml: "<p>Last edit</p>" },
      },
    });
  });

  it("keeps a mailbox draft another tab saved the reply as before recovery", async () => {
    const engine = createRevisionCheckingClient();
    const edit = {
      ...content,
      composeMode: "reply" as const,
      requestId: "compose-1",
    };
    const clock = vi.spyOn(Date, "now").mockReturnValue(2000);
    const leaving = await loadPage({
      saveDraft: () => new Promise(() => {}),
      readDraft: async () => ({ status: "missing" }),
    });
    leaving.drafts
      .createReplyDraftWriter(replyIdentity)
      .save({
        ...edit,
        draft: { ...content.draft, editableHtml: "<p>Last edit</p>" },
      })
      .catch(() => {});
    window.dispatchEvent(new Event("pagehide"));

    vi.resetModules();
    const otherTab = await loadPage(engine);
    clock.mockReturnValue(1000);
    await otherTab.drafts.createReplyDraftWriter(replyIdentity).save(edit);
    await otherTab.drafts.updateReplyDraftProviderState(
      replyIdentity,
      "compose-1",
      "provider-1",
    );
    clock.mockRestore();

    vi.resetModules();
    const reloaded = await loadPage(engine);

    expect(await reloaded.drafts.getReplyDraft(replyIdentity)).toMatchObject({
      content: {
        providerDraftId: "provider-1",
        draft: { editableHtml: "<p>Last edit</p>" },
      },
    });
  });

  it.each([
    "before",
    "after",
  ])("preserves a reopened draft when stale save runs %s pagehide", async (when) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    try {
      const page = await loadPage({
        saveDraft: async () => {
          throw new Error("offline");
        },
        readDraft: async () => ({ status: "missing" }),
      });
      const old = page.drafts.createReplyDraftWriter(replyIdentity);
      await old.save(content);
      const reopened = page.drafts.createReplyDraftWriter(replyIdentity, 1);
      await reopened.save({
        ...content,
        draft: { ...content.draft, editableHtml: "<p>New edit</p>" },
      });
      if (when === "after") window.dispatchEvent(new Event("pagehide"));
      clock.mockReturnValue(2000);
      await expect(old.save(content)).rejects.toThrow();
      if (when === "before") window.dispatchEvent(new Event("pagehide"));
    } finally {
      clock.mockRestore();
    }
    vi.resetModules();
    const reloaded = await loadPage(createRevisionCheckingClient());
    expect(await reloaded.drafts.getReplyDraft(replyIdentity)).toMatchObject({
      content: { draft: { editableHtml: "<p>New edit</p>" } },
    });
  });

  it("preserves a reopened draft when pagehide runs while a stale save is queued", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    const saveStarted = Promise.withResolvers<void>();
    const blockedSave = Promise.withResolvers<never>();
    let calls = 0;
    try {
      const page = await loadPage({
        saveDraft: () => {
          calls += 1;
          if (calls === 2) {
            saveStarted.resolve();
            return blockedSave.promise;
          }
          return Promise.reject(new Error("offline"));
        },
        readDraft: async () => ({ status: "missing" }),
      });
      const old = page.drafts.createReplyDraftWriter(replyIdentity);
      await old.save(content);
      const reopened = page.drafts.createReplyDraftWriter(replyIdentity, 1);
      const ownerSave = reopened.save({
        ...content,
        draft: { ...content.draft, editableHtml: "<p>New edit</p>" },
      });
      await saveStarted.promise;
      clock.mockReturnValue(2000);
      const staleSave = old.save(content);
      window.dispatchEvent(new Event("pagehide"));
      blockedSave.reject(new Error("offline"));
      await ownerSave;
      await expect(staleSave).rejects.toThrow();
    } finally {
      clock.mockRestore();
    }
    vi.resetModules();
    const reloaded = await loadPage(createRevisionCheckingClient());
    expect(await reloaded.drafts.getReplyDraft(replyIdentity)).toMatchObject({
      content: { draft: { editableHtml: "<p>New edit</p>" } },
    });
  });

  it.each([
    "before",
    "after",
  ])("preserves a reopened draft when stale cleanup runs %s pagehide", async (when) => {
    const page = await loadPage({
      saveDraft: async () => {
        throw new Error("offline");
      },
      readDraft: async () => ({ status: "missing" }),
    });
    const old = page.drafts.createReplyDraftWriter(replyIdentity);
    await old.save(content);
    const reopened = page.drafts.createReplyDraftWriter(replyIdentity, 1);
    await reopened.save({
      ...content,
      draft: { ...content.draft, editableHtml: "<p>New edit</p>" },
    });
    if (when === "after") window.dispatchEvent(new Event("pagehide"));
    await expect(old.clear()).rejects.toThrow();
    if (when === "before") window.dispatchEvent(new Event("pagehide"));
    vi.resetModules();
    const reloaded = await loadPage(createRevisionCheckingClient());
    expect(await reloaded.drafts.getReplyDraft(replyIdentity)).toMatchObject({
      content: { draft: { editableHtml: "<p>New edit</p>" } },
    });
  });

  it("drops a refused recovery-writer edit so it cannot overwrite a newer save on pagehide", async () => {
    const engine = createRevisionCheckingClient();
    const page = await loadPage(engine);
    const writerA = page.drafts.createReplyDraftWriter(replyIdentity);
    await writerA.save(content);
    const save = engine.saveDraft.getMockImplementation()!;
    engine.saveDraft.mockImplementationOnce(async (input) => {
      await save(input);
      throw new Error("lost response");
    });
    vi.spyOn(engine, "readDraft").mockRejectedValueOnce(new Error("offline"));
    await expect(writerA.clear()).rejects.toThrow();

    const writerB = page.drafts.createReplyDraftWriter(replyIdentity, 0);
    await writerB.save({
      ...content,
      draft: { ...content.draft, editableHtml: "<p>Writer B edit</p>" },
    });
    await expect(
      writerA.save({
        ...content,
        draft: { ...content.draft, editableHtml: "<p>Stale A edit</p>" },
      }),
    ).rejects.toThrow();

    window.dispatchEvent(new Event("pagehide"));
    expect(localStorage.length).toBe(0);
    vi.resetModules();
    const reloaded = await loadPage(engine);
    expect(await reloaded.drafts.getReplyDraft(replyIdentity)).toMatchObject({
      content: { draft: { editableHtml: "<p>Writer B edit</p>" } },
    });
  });

  it("keeps a queued writer backup when a prior writer flushes unchanged text offline", async () => {
    const page = await loadPage({
      saveDraft: async () => {
        throw new Error("offline");
      },
      readDraft: async () => ({ status: "missing" }),
    });
    const writerA = page.drafts.createReplyDraftWriter(replyIdentity);
    await writerA.save(content);
    const writerB = page.drafts.createReplyDraftWriter(replyIdentity, 1);

    const sameFlush = writerA.save(content);
    const newerEdit = writerB.save({
      ...content,
      draft: { ...content.draft, editableHtml: "<p>Queued B edit</p>" },
    });
    await sameFlush;
    await newerEdit;

    window.dispatchEvent(new Event("pagehide"));
    vi.resetModules();
    const reloaded = await loadPage(createRevisionCheckingClient());
    expect(await reloaded.drafts.getReplyDraft(replyIdentity)).toMatchObject({
      content: { draft: { editableHtml: "<p>Queued B edit</p>" } },
    });
  });

  it("keeps a writer's newer queued edit when another writer flushes unchanged text in between", async () => {
    const page = await loadPage({
      saveDraft: async () => {
        throw new Error("offline");
      },
      readDraft: async () => ({ status: "missing" }),
    });
    const writerA = page.drafts.createReplyDraftWriter(replyIdentity);
    await writerA.save(content);
    const writerB = page.drafts.createReplyDraftWriter(replyIdentity, 1);

    const sameFlushB = writerB.save(content);
    const newerEditA = writerA.save({
      ...content,
      draft: { ...content.draft, editableHtml: "<p>Newer A edit</p>" },
    });
    await sameFlushB;
    await newerEditA;

    window.dispatchEvent(new Event("pagehide"));
    vi.resetModules();
    const reloaded = await loadPage(createRevisionCheckingClient());
    expect(await reloaded.drafts.getReplyDraft(replyIdentity)).toMatchObject({
      content: { draft: { editableHtml: "<p>Newer A edit</p>" } },
    });
  });

  it("allows Undo after a new writer supersedes a retained recovery-writer error", async () => {
    const engine = createRevisionCheckingClient();
    const page = await loadPage(engine);
    const writerY = page.drafts.createReplyDraftWriter(replyIdentity);
    await writerY.save(content);
    const save = engine.saveDraft.getMockImplementation()!;
    engine.saveDraft.mockImplementationOnce(async (input) => {
      await save(input);
      throw new Error("lost response");
    });
    vi.spyOn(engine, "readDraft").mockRejectedValueOnce(new Error("offline"));
    await expect(writerY.clear()).rejects.toThrow();

    vi.spyOn(engine, "readDraft").mockRejectedValueOnce(new Error("offline"));
    await expect(
      writerY.save({
        ...content,
        draft: { ...content.draft, editableHtml: "<p>Stale Y edit</p>" },
      }),
    ).rejects.toThrow();

    const writerX = page.drafts.createReplyDraftWriter(replyIdentity, 0);
    await writerX.save({
      ...content,
      draft: { ...content.draft, editableHtml: "<p>Writer X edit</p>" },
    });
    const recover = await writerX.clear();
    expect(await recover?.()).toBe(true);
    expect(await page.drafts.getReplyDraft(replyIdentity)).toMatchObject({
      content: { draft: { editableHtml: "<p>Writer X edit</p>" } },
    });
  });

  it.each([
    "edit",
    "reopen",
  ])("discards an offline backup after %s", async (action) => {
    const page = await loadPage({
      saveDraft: async () => {
        throw new Error("offline");
      },
      readDraft: async () => ({ status: "missing" }),
    });
    const writer = page.drafts.createReplyDraftWriter(replyIdentity);
    await writer.save(content);
    window.dispatchEvent(new Event("pagehide"));
    expect(localStorage.length).toBe(1);
    if (action === "edit") {
      await writer.save({
        ...content,
        draft: { ...content.draft, editableHtml: "<p>Later</p>" },
      });
      await writer.clear();
    } else {
      await page.drafts.createReplyDraftWriter(replyIdentity, 1).clear();
    }
    window.dispatchEvent(new Event("pagehide"));
    expect(localStorage.length).toBe(0);
  });

  it("doesn't bring back an edit discarded before its save finished", async () => {
    const leaving = await loadPage({
      saveDraft: () => new Promise(() => {}),
      readDraft: async () => ({ status: "missing" }),
    });
    const writer = leaving.drafts.createReplyDraftWriter(replyIdentity);
    writer.save({ ...content, composeMode: "reply" }).catch(() => {});
    writer.clear().catch(() => {});
    window.dispatchEvent(new Event("pagehide"));

    expect(localStorage.length).toBe(0);
  });

  it("doesn't keep a reply written after its account's local mail was cleared", async () => {
    const page = await loadPage({
      saveDraft: () => new Promise(() => {}),
      readDraft: async () => ({ status: "missing" }),
    });
    const writer = page.drafts.createReplyDraftWriter(replyIdentity);
    page.drafts.clearLocalReplyDrafts("account");
    writer.save({ ...content, composeMode: "reply" }).catch(() => {});
    window.dispatchEvent(new Event("pagehide"));

    expect(localStorage.length).toBe(0);
  });

  it("recovers a kept reply when another kept entry is damaged", async () => {
    localStorage.setItem("inbox-zero:unsaved-reply-draft:broken", "{");
    const leaving = await loadPage({
      saveDraft: () => new Promise(() => {}),
      readDraft: async () => ({ status: "missing" }),
    });
    leaving.drafts
      .createReplyDraftWriter(replyIdentity)
      .save({ ...content, composeMode: "reply" })
      .catch(() => {});
    window.dispatchEvent(new Event("pagehide"));

    vi.resetModules();
    const reloaded = await loadPage(createRevisionCheckingClient());
    await reloaded.drafts.hydrateReplyDrafts("account");

    expect(reloaded.drafts.getReplyDraftThreadKeys()).toBe("account:thread");
  });

  it("drops drafts kept from a reload when the account's local mail is cleared", async () => {
    const leaving = await loadPage({
      saveDraft: () => new Promise(() => {}),
      readDraft: async () => ({ status: "missing" }),
    });
    leaving.drafts
      .createReplyDraftWriter(replyIdentity)
      .save({ ...content, composeMode: "reply" })
      .catch(() => {});
    window.dispatchEvent(new Event("pagehide"));
    expect(localStorage.length).toBe(1);

    leaving.drafts.clearLocalReplyDrafts("account");

    expect(localStorage.length).toBe(0);
  });

  it("does not restore a kept draft when all local drafts are cleared while recovery is in flight", async () => {
    const leaving = await loadPage({
      saveDraft: () => new Promise(() => {}),
      readDraft: async () => ({ status: "missing" }),
    });
    leaving.drafts
      .createReplyDraftWriter(replyIdentity)
      .save({ ...content, composeMode: "reply" })
      .catch(() => {});
    window.dispatchEvent(new Event("pagehide"));

    vi.resetModules();
    let finishRecoverSave!: () => void;
    const client = createRevisionCheckingClient();
    const baseSave = client.saveDraft.bind(client);
    client.saveDraft = vi.fn(async (input) => {
      await new Promise<void>((resolve) => {
        finishRecoverSave = resolve;
      });
      return baseSave(input);
    }) as typeof client.saveDraft;
    const reloaded = await loadPage(client);

    const loading = reloaded.drafts.getReplyDraft(replyIdentity);
    await vi.waitFor(() => expect(client.saveDraft).toHaveBeenCalledTimes(1));
    reloaded.drafts.clearLocalReplyDrafts();
    finishRecoverSave();
    await loading;

    expect(reloaded.drafts.getReplyDraftThreadKeys()).toBe("");
  });

  it("does not resurrect a cleared draft when provider state persistence races with clear", async () => {
    clearLocalReplyDrafts();
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    try {
      const writer = createReplyDraftWriter(replyIdentity);
      await writer.save({ ...content, requestId: "compose-race" });

      let releaseProviderSave!: () => void;
      const baseSave = client.saveDraft.bind(client);
      let providerSaveStarted = false;
      client.saveDraft = vi.fn(async (input) => {
        if (!providerSaveStarted) {
          providerSaveStarted = true;
          await new Promise<void>((resolve) => {
            releaseProviderSave = resolve;
          });
        }
        return baseSave(input);
      }) as typeof client.saveDraft;

      const providerUpdate = updateReplyDraftProviderState(
        replyIdentity,
        "compose-race",
        "provider-1",
      );
      await vi.waitFor(() => expect(providerSaveStarted).toBe(true));
      const cleared = writer.clear();
      releaseProviderSave();
      await Promise.all([providerUpdate, cleared]);

      const stored = await client.readDraft({
        accountId: replyIdentity.emailAccountId,
        draftId: replyIdentity.messageId,
      });
      expect(stored.status).toBe("found");
      expect(stored.content?.editableHtml).toBe("");
      expect(stored.content?.providerDraftId).toBeUndefined();
    } finally {
      setActiveMailClient(null);
    }
  });

  it("does not write stale draft revisions to the engine after the account is cleared mid-persist", async () => {
    clearLocalReplyDrafts();
    const client = createRevisionCheckingClient();
    setActiveMailClient(client as never);
    try {
      const writer = createReplyDraftWriter(replyIdentity);
      await writer.save({ ...content, requestId: "compose-clear" });

      let releaseFirstAttempt!: () => void;
      const baseSave = client.saveDraft.bind(client);
      let saveCallsAfterInitial = 0;
      client.saveDraft = vi.fn(async (input) => {
        saveCallsAfterInitial += 1;
        if (saveCallsAfterInitial === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstAttempt = resolve;
          });
          return { status: "conflict" as const, currentDraftRevision: 2 };
        }
        return baseSave(input);
      }) as typeof client.saveDraft;

      const pendingUpdate = updateReplyDraftProviderState(
        replyIdentity,
        "compose-clear",
        "provider-1",
      );
      await vi.waitFor(() => expect(saveCallsAfterInitial).toBe(1));
      clearLocalReplyDrafts("account");
      releaseFirstAttempt();
      await pendingUpdate;

      expect(saveCallsAfterInitial).toBe(1);
    } finally {
      setActiveMailClient(null);
    }
  });

  it("keeps a thread listed when one of two remote tabs clears its copy of a reply", async () => {
    const listeners = new Set<(event: { data: unknown }) => void>();
    vi.stubGlobal(
      "BroadcastChannel",
      class {
        addEventListener(
          _type: string,
          listener: (event: { data: unknown }) => void,
        ) {
          listeners.add(listener);
        }
        postMessage() {}
      },
    );
    try {
      vi.resetModules();
      const draftsModule = await import("./reply-drafts");
      const broadcast = (data: unknown) => {
        for (const listener of listeners) listener({ data });
      };
      broadcast({ ...replyIdentity, tabId: "tab-1", present: true });
      broadcast({ ...replyIdentity, tabId: "tab-2", present: true });
      broadcast({ ...replyIdentity, tabId: "tab-1", present: false });
      expect(draftsModule.getReplyDraftThreadKeys()).toBe("account:thread");
      broadcast({ ...replyIdentity, tabId: "tab-2", present: false });
      expect(draftsModule.getReplyDraftThreadKeys()).toBe("");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

async function saveDraftWithProvider() {
  await createReplyDraftWriter(identity).save({
    ...content,
    requestId: "compose-1",
  });
  await updateReplyDraftProviderState(identity, "compose-1", "provider-1");
}

function stubMailboxDraftLookup(exists: boolean) {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      status: exists ? 200 : 404,
      json: async () => (exists ? {} : { code: "DRAFT_NOT_FOUND" }),
    }),
  );
}

function createRevisionCheckingClient() {
  const drafts = new Map<
    string,
    {
      accountId: string;
      draftId: string;
      revision: number;
      content: Record<string, unknown>;
    }
  >();
  const keyOf = (key: { accountId: string; draftId: string }) =>
    `${key.accountId}:${key.draftId}`;
  const client = {
    conflicts: 0,
    saveDraft: vi.fn(
      async (input: {
        key: { accountId: string; draftId: string };
        expectedRevision: number | null;
        content: Record<string, unknown>;
      }) => {
        const currentRevision = drafts.get(keyOf(input.key))?.revision ?? null;
        if (input.expectedRevision !== currentRevision) {
          client.conflicts += 1;
          return {
            status: "conflict" as const,
            currentDraftRevision: currentRevision,
          };
        }
        const next = (currentRevision ?? 0) + 1;
        drafts.set(keyOf(input.key), {
          ...input.key,
          revision: next,
          content: input.content,
        });
        return {
          status: "saved" as const,
          draftRevision: next,
          revision: { databaseEpoch: "e", sequence: next },
        };
      },
    ),
    async readDraft(key: { accountId: string; draftId: string }) {
      const stored = drafts.get(keyOf(key));
      if (!stored) return { status: "missing" as const, content: undefined };
      return {
        status: "found" as const,
        draftRevision: stored.revision,
        content: stored.content,
      };
    },
    async listDrafts(accountId: string) {
      return [...drafts.values()]
        .filter((stored) => stored.accountId === accountId)
        .map((stored) => ({
          key: { accountId, draftId: stored.draftId },
          draftRevision: stored.revision,
          content: stored.content,
        }));
    },
  };
  return client;
}

async function loadPage(client: unknown) {
  const [drafts, activeClient] = await Promise.all([
    import("./reply-drafts"),
    import("./active-client"),
  ]);
  activeClient.setActiveMailClient(client as never);
  return { drafts, activeClient };
}
