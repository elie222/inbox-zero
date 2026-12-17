import { describe, expect, it, vi } from "vitest";
import {
  createMailNotificationTracker,
  createMailNotifier,
  MAX_DECISION_IDS,
  type MailNotificationDecision,
  newMailFromSyncPage,
  PENDING_RETRY_DELAYS_MS,
  parseMailNotificationDecision,
  requestMailNotificationDecision,
} from "./mail-notifications";
import type { SyncPage } from "@inboxzero/mail-core/sync";

describe("mail notifications", () => {
  it("returns individual sender, subject and thread payloads, never a count", () => {
    const track = createMailNotificationTracker(1000);
    expect(
      track(
        payload([
          message(),
          message({ id: "second", from: "ada@example.com", subject: "" }),
        ]),
        1200,
      ),
    ).toEqual([
      {
        emailAccountId: "account",
        id: "message",
        threadId: "thread/?",
        title: "Ada",
        body: "Hello",
        otpCode: null,
        otp: false,
      },
      {
        emailAccountId: "account",
        id: "second",
        threadId: "thread/?",
        title: "ada@example.com",
        body: "(no subject)",
        otpCode: null,
        otp: false,
      },
    ]);
  });

  it("deduplicates repeated sync results per account across renderer reloads", () => {
    const track = createMailNotificationTracker(1000);
    expect(track(payload([message(), message()]), 1200)).toHaveLength(1);
    expect(track(payload(), 1300)).toEqual([]);
    expect(track({ ...payload(), emailAccountId: "other" }, 1300)).toHaveLength(
      1,
    );
    expect(
      track(
        payload([message(), message({ id: "reply", receivedAt: 1250 })]),
        1300,
      ),
    ).toHaveLength(1);
  });

  it("ignores startup backlog, stale mail, future timestamps and malformed IPC", () => {
    const track = createMailNotificationTracker(1000);
    for (const value of [
      null,
      {},
      { ...payload(), emailAccountId: "../../login" },
      { ...payload(), messages: "bad" },
      payload([null, {}, 42]),
      payload([message({ threadId: "" })]),
      payload([message({ from: 42 })]),
      payload([message({ receivedAt: Number.NaN })]),
      payload([message({ receivedAt: 999 })]),
      payload([message({ receivedAt: 1201 })]),
    ]) {
      expect(track(value, 1200)).toEqual([]);
    }
    expect(track(payload(), 500_000)).toEqual([]);
  });

  it("ignores initial sync pages without an incremental checkpoint", () => {
    const page = syncPage();
    page.from.checkpoint = null;
    expect(newMailFromSyncPage(page).messages).toEqual([]);
  });

  it("extracts only unread inbox mail, excluding self-sent and partial metadata", () => {
    const page = syncPage();
    const patch = page.changes[0];
    if (patch.kind !== "message_patch") throw new Error("missing patch");
    page.changes.push(
      {
        ...patch,
        key: { ...patch.key, messageId: "read" },
        fields: { ...patch.fields, read: true },
      },
      {
        ...patch,
        key: { ...patch.key, messageId: "archive" },
        fields: { ...patch.fields, roles: [] },
      },
      {
        ...patch,
        key: { ...patch.key, messageId: "self" },
        fields: { ...patch.fields, roles: ["inbox", "sent"] },
      },
      {
        ...patch,
        key: { ...patch.key, messageId: "partial" },
        fields: { read: false },
      },
    );
    expect(newMailFromSyncPage(page)).toEqual(payload());
  });

  it("shows one OS notification per message and navigates and focuses the clicked thread", () => {
    const { notify, shown, openWindow } = notifier();
    notify(payload([message(), message({ id: "second" })]), 1200);
    expect(shown).toHaveLength(2);
    expect(shown[0].options).toEqual({ title: "Ada", body: "Hello" });
    shown[0].listeners.get("click")?.();
    expect(openWindow).toHaveBeenCalledWith(
      "https://app.example.com/account/mail?thread-id=thread%2F%3F",
      { navigate: true },
    );
  });

  it("shows a verification code with its sender and copies it only when clicked", () => {
    const { notify, shown, openWindow, copyText } = notifier();
    notify(
      payload([message({ subject: "482901 is your Acme verification code" })]),
      1200,
    );
    expect(shown[0].options).toEqual({
      title: "Verification code: 482901",
      body: "Ada: 482901 is your Acme verification code",
      actions: [{ type: "button", text: "Copy code" }],
    });
    expect(copyText).not.toHaveBeenCalled();

    shown[0].listeners.get("click")?.();
    expect(copyText).toHaveBeenCalledWith("482901");
    expect(openWindow).not.toHaveBeenCalled();

    shown[0].listeners.get("action")?.();
    expect(copyText).toHaveBeenCalledTimes(2);
  });

  it("opens a verification email whose code is not in the subject", () => {
    const { notify, shown, openWindow, copyText } = notifier();
    notify(
      payload([message({ subject: "Your Acme verification code" })]),
      1200,
    );
    expect(shown[0].options).toEqual({
      title: "Verification code",
      body: "Ada: Your Acme verification code",
    });
    shown[0].listeners.get("click")?.();
    expect(copyText).not.toHaveBeenCalled();
    expect(openWindow).toHaveBeenCalledOnce();
  });

  it("consumes focused arrivals without replaying them when focus is lost", () => {
    let focused = true;
    const { notify, shown } = notifier(() => focused);
    notify(payload(), 1200);
    focused = false;
    notify(payload(), 1300);
    expect(shown).toEqual([]);
    notify(payload([message({ id: "next" })]), 1300);
    expect(shown).toHaveLength(1);
  });
});

function message(overrides: Record<string, unknown> = {}) {
  return {
    id: "message",
    threadId: "thread/?",
    receivedAt: 1100,
    from: '"Ada" <ada@example.com>',
    subject: "Hello",
    ...overrides,
  };
}
function payload(messages: unknown[] = [message()]) {
  return { emailAccountId: "account", messages };
}
function syncPage(): SyncPage {
  return {
    session: { accountId: "account", generation: "g1" },
    requestId: "request",
    from: { streamId: "primary", generation: "g1", checkpoint: "old" },
    to: { streamId: "primary", generation: "g1", checkpoint: "new" },
    changes: [
      {
        kind: "message_patch",
        key: { accountId: "account", messageId: "message" },
        reference: {
          provider: "google",
          messageId: "message",
          conversationId: "thread/?",
          version: null,
        },
        fields: {
          read: false,
          roles: ["inbox"],
          receivedAtMs: 1100,
          from: '"Ada" <ada@example.com>',
          subject: "Hello",
        },
      },
    ],
    requiredHydration: [],
    roundComplete: true,
  };
}
describe("notification modes", () => {
  it("shows only the mail the server picks under the account's mode", async () => {
    const decide = vi.fn(async () => ({ notify: ["second"], pending: [] }));
    const { notify, shown } = notifier(() => false, { decide });
    notify(payload([message(), message({ id: "second" })]), 1200);
    expect(shown).toEqual([]);
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    expect(decide).toHaveBeenCalledWith("account", ["message", "second"]);
    expect(shown[0].options.title).toBe("Ada");
  });

  it("shows nothing when the mode is off", async () => {
    const decide = vi.fn(async () => ({ notify: [], pending: [] }));
    const { notify, shown } = notifier(() => false, { decide });
    notify(payload(), 1200);
    await vi.waitFor(() => expect(decide).toHaveBeenCalled());
    await Promise.resolve();
    expect(shown).toEqual([]);
  });

  it("keeps verification codes out of the mode", () => {
    const decide = vi.fn(async () => ({ notify: [], pending: [] }));
    const { notify, shown } = notifier(() => false, { decide });
    notify(
      payload([message({ subject: "482901 is your Acme verification code" })]),
      1200,
    );
    expect(shown).toHaveLength(1);
    expect(decide).not.toHaveBeenCalled();
  });

  it("falls back to showing everything when the server has no answer", async () => {
    const decide = vi.fn(async () => null);
    const { notify, shown } = notifier(() => false, { decide });
    notify(payload(), 1200);
    await vi.waitFor(() => expect(shown).toHaveLength(1));
  });

  it("falls back to showing everything when the request fails", async () => {
    const decide = vi.fn(async () => {
      throw new Error("offline");
    });
    const { notify, shown } = notifier(() => false, { decide });
    notify(payload(), 1200);
    await vi.waitFor(() => expect(shown).toHaveLength(1));
  });

  it("asks once more about mail the assistant has not sorted yet", async () => {
    const answers: MailNotificationDecision[] = [
      { notify: [], pending: ["message"] },
      { notify: ["message"], pending: [] },
    ];
    const decide = vi.fn(async () => answers.shift() ?? null);
    const scheduled: (() => void)[] = [];
    const { notify, shown } = notifier(() => false, {
      decide,
      schedule: (run) => scheduled.push(run),
    });
    notify(payload(), 1200);
    await vi.waitFor(() => expect(scheduled).toHaveLength(1));
    expect(shown).toEqual([]);
    scheduled[0]();
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    expect(decide).toHaveBeenCalledTimes(2);
  });

  it("keeps asking with growing gaps while the assistant is slow, then stops", async () => {
    const decide = vi.fn(async () => ({ notify: [], pending: ["message"] }));
    const delays: number[] = [];
    const scheduled: (() => void)[] = [];
    const { notify, shown } = notifier(() => false, {
      decide,
      schedule: (run, delayMs) => {
        delays.push(delayMs);
        scheduled.push(run);
      },
    });
    notify(payload(), 1200);
    for (let attempt = 0; attempt < PENDING_RETRY_DELAYS_MS.length; attempt++) {
      await vi.waitFor(() => expect(scheduled).toHaveLength(attempt + 1));
      scheduled[attempt]();
    }
    await vi.waitFor(() =>
      expect(decide).toHaveBeenCalledTimes(PENDING_RETRY_DELAYS_MS.length + 1),
    );
    await Promise.resolve();
    expect(scheduled).toHaveLength(PENDING_RETRY_DELAYS_MS.length);
    expect(delays).toEqual(PENDING_RETRY_DELAYS_MS);
    expect(shown).toEqual([]);
  });

  it("shows mail sorted as High priority on a later attempt", async () => {
    const answers: MailNotificationDecision[] = [
      { notify: [], pending: ["message"] },
      { notify: [], pending: ["message"] },
      { notify: ["message"], pending: [] },
    ];
    const decide = vi.fn(async () => answers.shift() ?? null);
    const scheduled: (() => void)[] = [];
    const { notify, shown } = notifier(() => false, {
      decide,
      schedule: (run) => scheduled.push(run),
    });
    notify(payload(), 1200);
    await vi.waitFor(() => expect(scheduled).toHaveLength(1));
    scheduled[0]();
    await vi.waitFor(() => expect(scheduled).toHaveLength(2));
    scheduled[1]();
    await vi.waitFor(() => expect(shown).toHaveLength(1));
  });

  it("asks about a large batch in requests the server accepts", async () => {
    const count = MAX_DECISION_IDS + 10;
    const messages = Array.from({ length: count }, (_, index) =>
      message({ id: `m${index}` }),
    );
    const decide = vi.fn(async (_account: string, ids: string[]) => ({
      notify: ids,
      pending: [],
    }));
    const { notify, shown } = notifier(() => false, { decide });
    notify(payload(messages), 1200);
    await vi.waitFor(() => expect(shown).toHaveLength(count));
    expect(decide.mock.calls.map(([, ids]) => ids.length)).toEqual([
      MAX_DECISION_IDS,
      10,
    ]);
  });

  it("asks again at once about ids the server left undecided", async () => {
    const decide = vi.fn(async (_account: string, ids: string[]) =>
      ids.length > 1
        ? { notify: [ids[0]], pending: [], undecided: ids.slice(1) }
        : { notify: ids, pending: [], undecided: [] },
    );
    const { notify, shown } = notifier(() => false, { decide });
    notify(payload([message(), message({ id: "second" })]), 1200);
    await vi.waitFor(() => expect(shown).toHaveLength(2));
    expect(decide.mock.calls.map(([, ids]) => ids)).toEqual([
      ["message", "second"],
      ["second"],
    ]);
  });

  it("shows ids a server keeps leaving undecided rather than asking forever", async () => {
    const decide = vi.fn(async (_account: string, ids: string[]) => ({
      notify: [],
      pending: [],
      undecided: ids,
    }));
    const { notify, shown } = notifier(() => false, { decide });
    notify(payload(), 1200);
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    expect(decide).toHaveBeenCalledOnce();
  });

  it("drops a decision that arrives after the window took focus", async () => {
    let focused = false;
    let release: (value: MailNotificationDecision) => void = () => {};
    const decide = vi.fn(
      () =>
        new Promise<MailNotificationDecision>((resolve) => {
          release = resolve;
        }),
    );
    const { notify, shown } = notifier(() => focused, { decide });
    notify(payload(), 1200);
    focused = true;
    release({ notify: ["message"], pending: [] });
    await Promise.resolve();
    await Promise.resolve();
    expect(shown).toEqual([]);
  });

  it("reads the server's decision and rejects other shapes", () => {
    expect(
      parseMailNotificationDecision({
        mode: "ALL",
        notify: ["a"],
        pending: [],
      }),
    ).toEqual({ notify: ["a"], pending: [], undecided: [] });
    expect(parseMailNotificationDecision({ notify: ["a"] })).toEqual({
      notify: ["a"],
      pending: [],
      undecided: [],
    });
    expect(
      parseMailNotificationDecision({
        notify: [],
        pending: [],
        undecided: ["b"],
      }),
    ).toEqual({ notify: [], pending: [], undecided: ["b"] });
    expect(parseMailNotificationDecision({ notify: [1] })).toBeNull();
    expect(parseMailNotificationDecision(null)).toBeNull();
    expect(parseMailNotificationDecision({ error: "x" })).toBeNull();
  });

  it("posts the message ids with the account header", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({ notify: ["m1"], pending: [] }),
    );
    await expect(
      requestMailNotificationDecision({
        origin: "https://app.example.com",
        emailAccountId: "account",
        messageIds: ["m1", "m2"],
        fetch,
      }),
    ).resolves.toEqual({ notify: ["m1"], pending: [], undecided: [] });
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("https://app.example.com/api/mail/notifications/decide");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({ "X-Email-Account-ID": "account" });
    expect(JSON.parse(String(init.body))).toEqual({ messageIds: ["m1", "m2"] });
  });

  it("treats a server without the endpoint as no answer", async () => {
    const fetch = vi.fn(async () => new Response("", { status: 404 }));
    await expect(
      requestMailNotificationDecision({
        origin: "https://app.example.com",
        emailAccountId: "account",
        messageIds: ["m1"],
        fetch,
      }),
    ).resolves.toBeNull();
  });
});

function notifier(
  isFocused = () => false,
  extra: Partial<Parameters<typeof createMailNotifier>[0]> = {},
) {
  const shown: {
    options: { title: string; body: string; actions?: unknown[] };
    listeners: Map<string, () => void>;
  }[] = [];
  const openWindow = vi.fn();
  const copyText = vi.fn();
  const { notify } = createMailNotifier({
    origin: "https://app.example.com",
    startedAt: 1000,
    isFocused,
    isSupported: () => true,
    openWindow,
    copyText,
    ...extra,
    createNotification: (options) => {
      const listeners = new Map<string, () => void>();
      return {
        on: (event, listener) => {
          listeners.set(event, listener);
        },
        show: () => {
          shown.push({ options, listeners });
        },
        close: () => {},
      };
    },
  });
  return { notify, shown, openWindow, copyText };
}
