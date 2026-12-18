import { extractOtpCode, isOtpSubject } from "@inboxzero/mail-core/otp";
import type { SyncPage } from "@inboxzero/mail-core/sync";

const MAX_MESSAGE_AGE_MS = 5 * 60_000;
/**
 * High priority waits for the server's rules, which usually run seconds after
 * arrival but can take minutes when the provider's push or the AI run is slow.
 * Mail still unsorted after the last attempt (about 3 minutes) is not shown.
 */
export const PENDING_RETRY_DELAYS_MS = [15_000, 30_000, 60_000, 90_000];
/** The most message ids the server decides in one request. */
export const MAX_DECISION_IDS = 50;

type MailNotification = {
  emailAccountId: string;
  id: string;
  threadId: string;
  title: string;
  body: string;
  otpCode: string | null;
  /** Verification codes notify whatever the account's notification mode. */
  otp: boolean;
};

/**
 * The server's answer under the account's notification mode (All, High
 * priority, Split, Off): which messages to show now, and which to ask about
 * again because the assistant has not sorted them yet.
 */
export type MailNotificationDecision = {
  notify: string[];
  pending: string[];
  /** Ids the server had no time to look at in this request; ask again. */
  undecided?: string[];
};

type NativeNotification = {
  on(
    event: "click" | "action" | "close" | "failed",
    listener: () => void,
  ): unknown;
  show(): void;
  close(): void;
};

// Keep the baseline in the main process so renderer reloads do not replay mail.
export function createMailNotificationTracker(startedAt = Date.now()) {
  const seen = new Map<string, number>();

  return (payload: unknown, now = Date.now()): MailNotification[] => {
    if (!payload || typeof payload !== "object") return [];
    if (!("emailAccountId" in payload) || !("messages" in payload)) return [];
    const { emailAccountId, messages } = payload;
    if (
      typeof emailAccountId !== "string" ||
      !/^[a-zA-Z0-9_-]{1,128}$/u.test(emailAccountId) ||
      !Array.isArray(messages) ||
      messages.length > 1000
    )
      return [];

    const cutoff = Math.max(startedAt, now - MAX_MESSAGE_AGE_MS);
    for (const [key, receivedAt] of seen) {
      if (receivedAt <= cutoff) seen.delete(key);
    }
    const notifications: MailNotification[] = [];
    for (const message of messages) {
      if (
        !message ||
        typeof message.id !== "string" ||
        !message.id ||
        message.id.length > 256 ||
        typeof message.threadId !== "string" ||
        !message.threadId ||
        message.threadId.length > 256 ||
        typeof message.from !== "string" ||
        message.from.length > 4096 ||
        typeof message.subject !== "string" ||
        message.subject.length > 16_384 ||
        typeof message.receivedAt !== "number" ||
        !Number.isFinite(message.receivedAt) ||
        message.receivedAt <= cutoff ||
        message.receivedAt > now
      )
        continue;
      const key = JSON.stringify([emailAccountId, message.id]);
      if (seen.has(key)) continue;
      seen.set(key, message.receivedAt);
      const subject = cleanText(message.subject);
      const mail = {
        emailAccountId,
        id: message.id,
        threadId: message.threadId,
        body: subject || "(no subject)",
      };
      if (isOtpSubject(subject)) {
        const otpCode = extractOtpCode([subject]);
        // Anyone can send a code-shaped subject, so the alert keeps the sender.
        notifications.push({
          ...mail,
          body: `${senderName(message.from)}: ${mail.body}`,
          title: otpCode
            ? `Verification code: ${otpCode}`
            : "Verification code",
          otpCode,
          otp: true,
        });
      } else {
        notifications.push({
          ...mail,
          title: senderName(message.from),
          otpCode: null,
          otp: false,
        });
      }
    }
    return notifications;
  };
}

export function newMailFromSyncPage(page: SyncPage) {
  const changes = page.from.checkpoint ? page.changes : [];
  return {
    emailAccountId: page.session.accountId,
    messages: changes.flatMap((change) => {
      if (change.kind !== "message_patch") return [];
      const { fields } = change;
      if (
        change.key.accountId !== page.session.accountId ||
        fields.read !== false ||
        !fields.roles?.includes("inbox") ||
        fields.roles.includes("sent") ||
        fields.roles.includes("draft") ||
        fields.roles.includes("trash") ||
        fields.roles.includes("spam") ||
        fields.receivedAtMs === undefined ||
        fields.from === undefined ||
        fields.subject === undefined
      )
        return [];
      return [
        {
          id: change.key.messageId,
          threadId: change.reference.conversationId,
          receivedAt: fields.receivedAtMs,
          from: fields.from,
          subject: fields.subject,
        },
      ];
    }),
  };
}

export function createMailNotifier(input: {
  origin: string;
  startedAt?: number;
  isFocused: () => boolean;
  isSupported: () => boolean;
  createNotification: (options: {
    title: string;
    body: string;
    actions?: { type: "button"; text: string }[];
  }) => NativeNotification;
  openWindow: (url: string, options: { navigate: boolean }) => unknown;
  copyText: (text: string) => void;
  /**
   * Asks the server which new mail to show. Without it, or when it returns
   * null (an older server, a network error), every new message shows.
   */
  decide?: (
    emailAccountId: string,
    messageIds: string[],
  ) => Promise<MailNotificationDecision | null>;
  schedule?: (run: () => void, delayMs: number) => void;
}) {
  const track = createMailNotificationTracker(input.startedAt);
  const active = new Set<NativeNotification>();
  const schedule =
    input.schedule ??
    ((run, delayMs) => {
      setTimeout(run, delayMs);
    });
  let closed = false;

  const showAll = (mails: MailNotification[]) => {
    for (const mail of mails) show(mail);
  };

  /**
   * Asks about every id, at most MAX_DECISION_IDS per request, and asks again
   * at once about ids the server left undecided. A request with no answer (an
   * older server, a network error) shows its messages, as before modes.
   */
  const askServer = async (
    decide: NonNullable<typeof input.decide>,
    emailAccountId: string,
    ids: string[],
  ) => {
    const notify = new Set<string>();
    const pending = new Set<string>();
    let queue = ids;
    while (queue.length && !closed) {
      const chunk = queue.slice(0, MAX_DECISION_IDS);
      const rest = queue.slice(MAX_DECISION_IDS);
      let decision: MailNotificationDecision | null = null;
      try {
        decision = await decide(emailAccountId, chunk);
      } catch {
        decision = null;
      }
      if (!decision) {
        for (const id of chunk) notify.add(id);
        queue = rest;
        continue;
      }
      for (const id of decision.notify) notify.add(id);
      for (const id of decision.pending) pending.add(id);
      const undecided = new Set(decision.undecided ?? []);
      const again = chunk.filter(
        (id) => undecided.has(id) && !notify.has(id) && !pending.has(id),
      );
      // A server that decides none of them would loop; show them instead.
      if (again.length === chunk.length) {
        for (const id of again) notify.add(id);
        queue = rest;
      } else {
        queue = [...again, ...rest];
      }
    }
    return { notify, pending };
  };

  const decideAndShow = async (mails: MailNotification[], attempt: number) => {
    const decide = input.decide;
    if (!decide) return showAll(mails);
    const { notify, pending } = await askServer(
      decide,
      mails[0].emailAccountId,
      mails.map((mail) => mail.id),
    );
    if (closed || input.isFocused()) return;
    showAll(mails.filter((mail) => notify.has(mail.id)));
    const waiting = mails.filter(
      (mail) => pending.has(mail.id) && !notify.has(mail.id),
    );
    const delay = PENDING_RETRY_DELAYS_MS[attempt];
    if (waiting.length && delay !== undefined)
      schedule(() => {
        if (!closed) decideAndShow(waiting, attempt + 1).catch(() => {});
      }, delay);
  };

  return {
    notify(payload: unknown, now = Date.now()) {
      const messages = track(payload, now);
      if (input.isFocused() || !input.isSupported()) return;
      showAll(messages.filter((mail) => mail.otp));
      const mails = messages.filter((mail) => !mail.otp);
      if (!mails.length) return;
      if (!input.decide) showAll(mails);
      else decideAndShow(mails, 0).catch(() => {});
    },
    close() {
      closed = true;
      for (const notification of active) notification.close();
      active.clear();
    },
  };

  function show(mail: MailNotification) {
    const { otpCode } = mail;
    const notification = input.createNotification({
      title: mail.title,
      body: mail.body,
      ...(otpCode ? { actions: [{ type: "button", text: "Copy code" }] } : {}),
    });
    active.add(notification);
    if (otpCode) {
      // Copying on click, not on arrival, keeps whatever the user had on
      // the clipboard until they ask for the code.
      const copy = () => input.copyText(otpCode);
      notification.on("click", copy);
      notification.on("action", copy);
    } else {
      notification.on("click", () => {
        const url = new URL(`/${mail.emailAccountId}/mail`, input.origin);
        url.searchParams.set("thread-id", mail.threadId);
        input.openWindow(url.toString(), { navigate: true });
      });
    }
    const release = () => {
      active.delete(notification);
    };
    notification.on("close", release);
    notification.on("failed", release);
    notification.show();
  }
}

function cleanText(value: string) {
  return value.replace(/\p{Cc}/gu, " ").trim();
}

function senderName(from: string) {
  const value = cleanText(from);
  const match = /^(.*?)\s*<([^<>]+)>$/u.exec(value);
  if (!match) return value;
  return match[1].replace(/^"|"$/gu, "").trim() || match[2].trim();
}

/** Reads the server's decision, or null when it is not one (an older server). */
export function parseMailNotificationDecision(
  value: unknown,
): MailNotificationDecision | null {
  if (!value || typeof value !== "object") return null;
  const { notify, pending } = value as Record<string, unknown>;
  const isIdList = (list: unknown): list is string[] =>
    Array.isArray(list) && list.every((id) => typeof id === "string");
  if (!isIdList(notify)) return null;
  const { undecided } = value as Record<string, unknown>;
  return {
    notify,
    pending: isIdList(pending) ? pending : [],
    undecided: isIdList(undecided) ? undecided : [],
  };
}

/** Asks the web app which new mail notifies, under the account's mode. */
export async function requestMailNotificationDecision(input: {
  origin: string;
  emailAccountId: string;
  messageIds: string[];
  fetch: (url: string, init: RequestInit) => Promise<Response>;
}): Promise<MailNotificationDecision | null> {
  const response = await input.fetch(
    new URL("/api/mail/notifications/decide", input.origin).toString(),
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Email-Account-ID": input.emailAccountId,
      },
      body: JSON.stringify({
        messageIds: input.messageIds.slice(0, MAX_DECISION_IDS),
      }),
    },
  );
  if (!response.ok) return null;
  return parseMailNotificationDecision(await response.json());
}
