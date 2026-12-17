import PostalMime from "postal-mime";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getEmail, createTestLogger } from "@/__tests__/helpers";
import { parseMessage } from "@/utils/gmail/message";
import { CALENDAR_INVITATION_LIMITS } from "@/utils/calendar/invitations/constants";
import type { EmailProvider } from "@/utils/email/types";
import {
  getCalendarInvitation,
  respondToCalendarInvitation,
} from "@/utils/calendar/invitations/service";
const mocks = vi.hoisted(() => ({
  connections: vi.fn(),
  findEvent: vi.fn(),
  respond: vi.fn(),
  redisStore: new Map<string, string>(),
}));
vi.mock("@/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/env")>();
  return {
    ...actual,
    env: {
      ...actual.env,
      REDIS_HTTP_URL: "https://redis.test",
      REDIS_HTTP_TOKEN: "test-token",
    },
  };
});
// Stands in for the Lua scripts of utils/redis/calendar-invitation-reply.ts,
// which Redis runs atomically. Values: "sent:<attempt>:<response>" and
// "pending:<attempt>:<response>:<response last sent>".
vi.mock("@/utils/redis", () => ({
  redis: {
    set: vi.fn(async (key: string, value: string) => {
      mocks.redisStore.set(key, value);
      return "OK";
    }),
    del: vi.fn(async (key: string) => (mocks.redisStore.delete(key) ? 1 : 0)),
    eval: vi.fn(async (script: string, [key]: string[], args: string[]) => {
      const current = mocks.redisStore.get(key) ?? "";
      const [state, attempt, response, lastSent = ""] = current.split(":");
      if (script.startsWith("-- claim")) {
        const [id, wanted] = args;
        if (response === wanted && state === "sent") return 1;
        if (response === wanted && state === "pending") return 2;
        const previous =
          state === "sent" ? response : state === "pending" ? lastSent : "";
        mocks.redisStore.set(key, `pending:${id}:${wanted}:${previous}`);
        return 0;
      }
      if (script.startsWith("-- mark sent")) {
        const [id, sent] = args;
        if (state === "pending" && attempt !== id) {
          mocks.redisStore.set(key, `pending:${attempt}:${response}:${sent}`);
          return 0;
        }
        mocks.redisStore.set(key, `sent:${id}:${sent}`);
        return 1;
      }
      const [id] = args;
      if (state !== "pending" || attempt !== id) return 0;
      if (lastSent) mocks.redisStore.set(key, `sent::${lastSent}`);
      else mocks.redisStore.delete(key);
      return 1;
    }),
  },
}));
vi.mock("@/utils/prisma", () => ({
  default: { calendarConnection: { findMany: mocks.connections } },
}));
vi.mock("@/utils/calendar/event-provider", () => ({
  createCalendarEventProvider: () => ({
    findInvitationEvent: mocks.findEvent,
    respondToInvitation: mocks.respond,
  }),
}));
const content =
  "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nUID:meeting@example.com\r\nDTSTART:20261001T100000Z\r\nORGANIZER:mailto:organizer@example.com\r\nATTENDEE:mailto:user@example.com\r\nEND:VEVENT\r\nEND:VCALENDAR";
const getMessage = vi.fn();
const getAttachment = vi.fn();
const sendEmail = vi.fn();
const emailProvider = {
  getMessage,
  getAttachment,
  sendEmail,
} as unknown as EmailProvider;
const params = {
  emailAccountId: "account",
  email: "user@example.com",
  emailProvider,
  messageId: "message",
  response: "accepted" as const,
  logger: createTestLogger(),
};

beforeEach(() => {
  vi.clearAllMocks();
  getMessage.mockResolvedValue({ ...getEmail(), calendarContent: content });
  mocks.connections.mockResolvedValue([]);
  mocks.findEvent.mockResolvedValue({ id: "event", response: null });
  mocks.respond.mockResolvedValue(undefined);
  mocks.redisStore.clear();
});

describe("responding to calendar invitations", () => {
  it("uses email fallback when the calendar has no refresh token", async () => {
    mocks.connections.mockResolvedValue([
      { provider: "google", refreshToken: null },
    ]);
    await expect(respondToCalendarInvitation(params)).resolves.toEqual({
      response: "accepted",
      calendarSynced: false,
    });
    expect(mocks.findEvent).not.toHaveBeenCalled();
    expect(sendEmail).toHaveBeenCalledOnce();
  });

  it("skips unusable calendar credentials before checking a usable connection", async () => {
    mocks.connections.mockResolvedValue([
      { provider: "google", refreshToken: null },
      { provider: "microsoft", refreshToken: "refresh" },
    ]);
    await expect(respondToCalendarInvitation(params)).resolves.toEqual({
      response: "accepted",
      calendarSynced: true,
    });
    expect(mocks.findEvent).toHaveBeenCalledOnce();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("sends an iMIP reply when no matching calendar is connected", async () => {
    await expect(respondToCalendarInvitation(params)).resolves.toEqual({
      response: "accepted",
      calendarSynced: false,
    });
    expect(sendEmail).toHaveBeenCalledOnce();
    expect(sendEmail.mock.calls[0][0]).toMatchObject({
      to: "organizer@example.com",
      attachments: [
        { contentType: "text/calendar; method=REPLY; charset=UTF-8" },
      ],
    });
    expect(sendEmail.mock.calls[0][0].attachments[0].content).toContain(
      "METHOD:REPLY",
    );
  });

  it("does not email the organiser the same answer again on a retry", async () => {
    await expect(respondToCalendarInvitation(params)).resolves.toEqual({
      response: "accepted",
      calendarSynced: false,
    });
    await expect(respondToCalendarInvitation(params)).resolves.toEqual({
      response: "accepted",
      calendarSynced: false,
      alreadySent: true,
    });
    expect(sendEmail).toHaveBeenCalledOnce();
  });

  it("emails every changed answer, including a switch back to an earlier one", async () => {
    for (const response of ["accepted", "declined", "accepted"] as const) {
      await expect(
        respondToCalendarInvitation({ ...params, response }),
      ).resolves.toEqual({ response, calendarSynced: false });
    }
    expect(sendEmail).toHaveBeenCalledTimes(3);
    expect(sendEmail.mock.calls.map(([email]) => email.messageText)).toEqual([
      "Invitation response: accepted.",
      "Invitation response: declined.",
      "Invitation response: accepted.",
    ]);
  });

  it("refuses a second call with the same answer while the first is sending", async () => {
    const send = deferred();
    sendEmail.mockReturnValueOnce(send.promise);
    const first = respondToCalendarInvitation(params);
    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledOnce());

    // The first send may still fail, so the second is not told it was sent.
    await expect(respondToCalendarInvitation(params)).rejects.toThrow(
      "being emailed to the organiser",
    );

    send.resolve(undefined);
    await expect(first).resolves.toEqual({
      response: "accepted",
      calendarSynced: false,
    });
    await expect(respondToCalendarInvitation(params)).resolves.toMatchObject({
      alreadySent: true,
    });
    expect(sendEmail).toHaveBeenCalledOnce();
  });

  it("lets a retry send when the send it waited for failed", async () => {
    const send = deferred();
    sendEmail.mockReturnValueOnce(send.promise);
    const first = respondToCalendarInvitation(params);
    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledOnce());
    await expect(respondToCalendarInvitation(params)).rejects.toThrow(
      "being emailed to the organiser",
    );

    send.reject(new Error("Send failed"));
    await expect(first).rejects.toThrow("Send failed");
    await expect(respondToCalendarInvitation(params)).resolves.toEqual({
      response: "accepted",
      calendarSynced: false,
    });
    expect(sendEmail).toHaveBeenCalledTimes(2);
  });

  it("leaves a later answer's record alone when an earlier send fails", async () => {
    const send = deferred();
    sendEmail.mockReturnValueOnce(send.promise);
    const first = respondToCalendarInvitation(params);
    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledOnce());
    await respondToCalendarInvitation({ ...params, response: "declined" });
    await respondToCalendarInvitation(params);

    send.reject(new Error("Send failed"));
    await expect(first).rejects.toThrow("Send failed");
    // The later accept went out, so a retry of it is not sent again.
    await expect(respondToCalendarInvitation(params)).resolves.toMatchObject({
      alreadySent: true,
    });
    expect(sendEmail).toHaveBeenCalledTimes(3);
  });

  it("records the answer that reached the organiser last", async () => {
    const send = deferred();
    sendEmail.mockReturnValueOnce(send.promise);
    const accept = respondToCalendarInvitation(params);
    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledOnce());
    await respondToCalendarInvitation({ ...params, response: "declined" });

    // The accept arrives after the decline, so declining again must send.
    send.resolve(undefined);
    await accept;
    await expect(
      respondToCalendarInvitation({ ...params, response: "declined" }),
    ).resolves.toEqual({ response: "declined", calendarSynced: false });
    expect(sendEmail).toHaveBeenCalledTimes(3);
  });

  it("keeps a finished send that a later attempt overtook when that attempt fails", async () => {
    await respondToCalendarInvitation({ ...params, response: "declined" });
    const acceptSend = deferred();
    const declineSend = deferred();
    sendEmail
      .mockReturnValueOnce(acceptSend.promise)
      .mockReturnValueOnce(declineSend.promise);
    const accept = respondToCalendarInvitation(params);
    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(2));
    const decline = respondToCalendarInvitation({
      ...params,
      response: "declined",
    });
    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(3));

    acceptSend.resolve(undefined);
    await accept;
    declineSend.reject(new Error("Send failed"));
    await expect(decline).rejects.toThrow("Send failed");

    // The accept is now the organiser's latest answer.
    await expect(respondToCalendarInvitation(params)).resolves.toMatchObject({
      alreadySent: true,
    });
    await expect(
      respondToCalendarInvitation({ ...params, response: "declined" }),
    ).resolves.toEqual({ response: "declined", calendarSynced: false });
    expect(sendEmail).toHaveBeenCalledTimes(4);
  });

  it("records the overtaking attempt's answer when both sends finish", async () => {
    const acceptSend = deferred();
    const declineSend = deferred();
    sendEmail
      .mockReturnValueOnce(acceptSend.promise)
      .mockReturnValueOnce(declineSend.promise);
    const accept = respondToCalendarInvitation(params);
    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledOnce());
    const decline = respondToCalendarInvitation({
      ...params,
      response: "declined",
    });
    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(2));

    acceptSend.resolve(undefined);
    await accept;
    declineSend.resolve(undefined);
    await decline;

    await expect(
      respondToCalendarInvitation({ ...params, response: "declined" }),
    ).resolves.toMatchObject({ alreadySent: true });
    await expect(respondToCalendarInvitation(params)).resolves.toEqual({
      response: "accepted",
      calendarSynced: false,
    });
    expect(sendEmail).toHaveBeenCalledTimes(3);
  });

  it("lets a retry send after the emailed reply failed", async () => {
    sendEmail.mockRejectedValueOnce(new Error("Send failed"));
    await expect(respondToCalendarInvitation(params)).rejects.toThrow(
      "Send failed",
    );
    await expect(respondToCalendarInvitation(params)).resolves.toEqual({
      response: "accepted",
      calendarSynced: false,
    });
    expect(sendEmail).toHaveBeenCalledTimes(2);
  });

  it("keeps the earlier answer when a changed answer fails to send", async () => {
    await respondToCalendarInvitation(params);
    sendEmail.mockRejectedValueOnce(new Error("Send failed"));
    await expect(
      respondToCalendarInvitation({ ...params, response: "declined" }),
    ).rejects.toThrow("Send failed");
    await expect(respondToCalendarInvitation(params)).resolves.toMatchObject({
      alreadySent: true,
    });
    expect(sendEmail).toHaveBeenCalledTimes(2);
  });

  it("sends a changed answer after a failed claim left the earlier one stored", async () => {
    const { redis } = await import("@/utils/redis");
    await respondToCalendarInvitation(params);
    vi.mocked(redis.eval).mockRejectedValueOnce(new Error("redis down"));
    await expect(
      respondToCalendarInvitation({ ...params, response: "declined" }),
    ).resolves.toEqual({ response: "declined", calendarSynced: false });
    // The organiser's last answer is declined, so accepting again must send.
    await expect(respondToCalendarInvitation(params)).resolves.toEqual({
      response: "accepted",
      calendarSynced: false,
    });
    expect(sendEmail).toHaveBeenCalledTimes(3);
  });

  it("emails a change back after the calendar sent a different answer", async () => {
    await respondToCalendarInvitation(params);
    mocks.connections.mockResolvedValueOnce([
      { provider: "google", refreshToken: "refresh" },
    ]);
    await expect(
      respondToCalendarInvitation({ ...params, response: "declined" }),
    ).resolves.toEqual({ response: "declined", calendarSynced: true });
    // The calendar is gone now; the organiser's last answer was declined.
    await expect(respondToCalendarInvitation(params)).resolves.toEqual({
      response: "accepted",
      calendarSynced: false,
    });
    expect(sendEmail).toHaveBeenCalledTimes(2);
  });

  it("asks to confirm an organiser who did not send the invitation before emailing them", async () => {
    getMessage.mockResolvedValue({
      ...getEmail(),
      headers: { from: "Mallory <mallory@example.net>" },
      calendarContent: content,
    });
    await expect(
      respondToCalendarInvitation({ ...params, confirmOrganizer: {} }),
    ).rejects.toThrow(
      "The invitation names organizer@example.com as organiser, but the email came from mallory@example.net.",
    );
    expect(sendEmail).not.toHaveBeenCalled();

    await expect(
      respondToCalendarInvitation({
        ...params,
        confirmOrganizer: { organizer: "Organizer@Example.com" },
      }),
    ).resolves.toEqual({ response: "accepted", calendarSynced: false });
    expect(sendEmail).toHaveBeenCalledOnce();
    expect(sendEmail.mock.calls[0][0].to).toBe("organizer@example.com");
  });

  it("emails an organiser who sent the invitation without asking", async () => {
    getMessage.mockResolvedValue({
      ...getEmail(),
      headers: { from: "Organizer <organizer@example.com>" },
      calendarContent: content,
    });
    await expect(
      respondToCalendarInvitation({ ...params, confirmOrganizer: {} }),
    ).resolves.toEqual({ response: "accepted", calendarSynced: false });
    expect(sendEmail).toHaveBeenCalledOnce();
  });

  it("updates a matched event without sending a duplicate reply email", async () => {
    mocks.connections.mockResolvedValue([
      { provider: "google", refreshToken: "refresh" },
    ]);
    await expect(respondToCalendarInvitation(params)).resolves.toEqual({
      response: "accepted",
      calendarSynced: true,
    });
    expect(mocks.respond).toHaveBeenCalledOnce();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("responds through the calendar event the mailbox linked to the invitation", async () => {
    mocks.connections.mockResolvedValue([
      { provider: "microsoft", refreshToken: "refresh" },
    ]);
    getMessage.mockResolvedValue({
      ...getEmail(),
      calendarContent: content,
      calendarEventId: "linked-event",
    });
    await expect(respondToCalendarInvitation(params)).resolves.toEqual({
      response: "accepted",
      calendarSynced: true,
    });
    expect(mocks.findEvent).toHaveBeenCalledWith(
      expect.objectContaining({ uid: "meeting@example.com" }),
      "linked-event",
    );
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("does not send an email fallback after a calendar write failure", async () => {
    mocks.connections.mockResolvedValue([
      { provider: "google", refreshToken: "refresh" },
    ]);
    mocks.respond.mockRejectedValue(new Error("Provider unavailable"));
    await expect(respondToCalendarInvitation(params)).rejects.toThrow(
      "Provider unavailable",
    );
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("reads attachment data through the authenticated message", async () => {
    getMessage.mockResolvedValue({
      ...getEmail(),
      attachments: [
        {
          attachmentId: "attachment",
          filename: "invite.ics",
          mimeType: "text/calendar",
          size: content.length,
        },
      ],
    });
    getAttachment.mockResolvedValue({
      data: Buffer.from(content).toString("base64"),
      size: content.length,
    });
    await respondToCalendarInvitation(params);
    expect(getAttachment).toHaveBeenCalledWith("message", "attachment");
    expect(sendEmail).toHaveBeenCalledOnce();
  });

  it("refuses invitations addressed to another attendee", async () => {
    await expect(
      respondToCalendarInvitation({ ...params, email: "other@example.com" }),
    ).rejects.toThrow("does not contain an invitation");
    expect(mocks.connections).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });
});

describe("loading calendar invitations", () => {
  it("responds when MIME normalization changes attachment line endings", async () => {
    const mime = await PostalMime.parse(
      `MIME-Version: 1.0\r\nContent-Type: text/calendar; method=REQUEST\r\n\r\n${content}`,
      { attachmentEncoding: "utf8" },
    );
    getMessage.mockResolvedValue({
      ...getEmail(),
      isMeetingInvitation: true,
      calendarContent: String(mime.attachments[0].content),
      attachments: [
        {
          attachmentId: "calendar",
          filename: "invite.ics",
          mimeType: "text/calendar",
          size: content.length,
        },
      ],
    });
    getAttachment.mockResolvedValue({
      data: Buffer.from(content).toString("base64"),
      size: content.length,
    });
    expect((await getCalendarInvitation(params)).invitation).not.toBeNull();
    await expect(respondToCalendarInvitation(params)).resolves.toMatchObject({
      response: "accepted",
    });
    expect(sendEmail).toHaveBeenCalledOnce();
  });

  it.each([
    false,
    true,
  ])("loads duplicate calendar attachments (inline content: %s)", async (inline) => {
    getMessage.mockResolvedValue(
      parseMessage(
        {
          payload: {
            mimeType: "multipart/mixed",
            body: {},
            parts: [
              {
                mimeType: "multipart/alternative",
                body: {},
                parts: [
                  {
                    mimeType: "text/calendar",
                    body: inline
                      ? {
                          data: Buffer.from(content).toString("base64url"),
                          size: content.length,
                        }
                      : { attachmentId: "calendar", size: content.length },
                  },
                ],
              },
              {
                mimeType: "application/ics",
                filename: "invite.ics",
                body: { attachmentId: "download", size: content.length },
              },
            ],
          },
        },
        { includeCalendarContent: true },
      ),
    );
    getAttachment.mockResolvedValue({
      data: Buffer.from(content).toString("base64url"),
      size: content.length,
    });
    expect((await getCalendarInvitation(params)).invitation).not.toBeNull();
  });

  it.each([
    false,
    true,
  ])("rejects conflicting calendar attachments before responding (inline: %s)", async (inline) => {
    getMessage.mockResolvedValue({
      ...getEmail(),
      isMeetingInvitation: true,
      calendarContent: inline ? content : undefined,
      attachments: [
        {
          attachmentId: "calendar",
          filename: "",
          mimeType: "text/calendar",
          size: content.length,
        },
        {
          attachmentId: "download",
          filename: "invite.ics",
          mimeType: "application/ics",
          size: content.length,
        },
      ],
    });
    getAttachment.mockResolvedValueOnce({
      data: Buffer.from(content).toString("base64"),
      size: content.length,
    });
    getAttachment.mockResolvedValueOnce({
      data: Buffer.from(
        content.replace("meeting@example.com", "other@example.com"),
      ).toString("base64"),
      size: content.length,
    });
    await expect(respondToCalendarInvitation(params)).rejects.toThrow(
      "does not contain an invitation",
    );
    expect(sendEmail).not.toHaveBeenCalled();
    expect(mocks.respond).not.toHaveBeenCalled();
  });

  it("loads an Exchange-regenerated invitation alongside the sender's .ics", async () => {
    const exchangeContent = content
      .replace(
        "VERSION:2.0",
        "PRODID:Microsoft Exchange Server 2010\r\nVERSION:2.0",
      )
      .replace("ORGANIZER:mailto:", "ORGANIZER;CN=Organizer:MAILTO:");
    getMessage.mockResolvedValue({
      ...getEmail(),
      isMeetingInvitation: true,
      calendarContent: exchangeContent,
      attachments: [
        {
          attachmentId: "download",
          filename: "invite.ics",
          mimeType: "application/ics",
          size: content.length,
        },
      ],
    });
    getAttachment.mockResolvedValue({
      data: Buffer.from(content).toString("base64"),
      size: content.length,
    });
    expect((await getCalendarInvitation(params)).invitation).not.toBeNull();
  });

  it("rejects inline content that conflicts with a single attachment", async () => {
    getMessage.mockResolvedValue({
      ...getEmail(),
      calendarContent: content,
      attachments: [
        {
          attachmentId: "download",
          filename: "invite.ics",
          size: content.length,
        },
      ],
    });
    getAttachment.mockResolvedValue({
      data: Buffer.from(
        content.replace("meeting@example.com", "other@example.com"),
      ).toString("base64"),
      size: content.length,
    });
    await expect(respondToCalendarInvitation(params)).rejects.toThrow(
      "does not contain an invitation",
    );
    expect(sendEmail).not.toHaveBeenCalled();
    expect(mocks.respond).not.toHaveBeenCalled();
  });

  it("rejects oversized duplicate attachments before downloading", async () => {
    getMessage.mockResolvedValue({
      ...getEmail(),
      calendarContent: content,
      attachments: [
        {
          attachmentId: "calendar",
          filename: "invite.ics",
          size: content.length,
        },
        {
          attachmentId: "large-calendar",
          filename: "invite.ics",
          size: CALENDAR_INVITATION_LIMITS.content + 1,
        },
      ],
    });
    expect(await getCalendarInvitation(params)).toEqual({ invitation: null });
    expect(getAttachment).not.toHaveBeenCalled();
  });

  it("returns the current calendar response without exposing raw invitation data", async () => {
    mocks.connections.mockResolvedValue([
      { provider: "google", refreshToken: "refresh" },
    ]);
    mocks.findEvent.mockResolvedValue({ id: "event", response: "accepted" });
    expect(await getCalendarInvitation(params)).toEqual({
      invitation: {
        title: "Calendar invitation",
        organizer: "organizer@example.com",
        recurring: false,
        response: "accepted",
        calendarSynced: true,
        start: "2026-10-01T10:00:00.000Z",
        end: null,
        allDay: false,
        location: null,
        conferenceUrl: null,
      },
    });
    expect(mocks.connections).toHaveBeenCalledWith({
      where: {
        emailAccountId: "account",
        isConnected: true,
        email: { equals: "user@example.com", mode: "insensitive" },
      },
    });
  });

  it("rejects ambiguous calendar matches without sending a response", async () => {
    mocks.connections.mockResolvedValue([
      { provider: "google", refreshToken: "refresh" },
      { provider: "microsoft", refreshToken: "refresh" },
    ]);
    await expect(respondToCalendarInvitation(params)).rejects.toThrow(
      "multiple calendars",
    );
    expect(mocks.respond).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });
});

function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
