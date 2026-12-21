import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  getMessagesBatch,
  getRawMessagePrefix,
  hasPreviousCommunicationsWithSenderOrDomain,
  parseMessage,
} from "./message";
import { getBatch } from "@/utils/gmail/batch";
import { createTestLogger } from "@/__tests__/helpers";
import { sleep } from "@/utils/sleep";

vi.mock("@/utils/gmail/batch");
vi.mock("@/utils/sleep", () => ({
  sleep: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("gmail-api-parse-message", () => ({
  default: vi.fn((m) => m),
}));

afterEach(() => {
  vi.restoreAllMocks();
});

describe("parseMessage", () => {
  const inlineImage = {
    attachmentId: "inline-image",
    filename: "screenshot.png",
    headers: {
      "content-description": "",
      "content-disposition": "inline; filename=screenshot.png",
      "content-id": "<screenshot@inboxzero.local>",
      "content-transfer-encoding": "base64",
      "content-type": "image/png",
    },
    mimeType: "image/png",
    size: 100_000,
  };

  it("detects calendar MIME parts without decoding their contents in lists", () => {
    const message = parseMessage({
      payload: {
        parts: [
          {
            mimeType: "text/calendar",
            body: {
              data: Buffer.from("BEGIN:VCALENDAR").toString("base64url"),
            },
          },
        ],
      },
    });
    expect(message.isMeetingInvitation).toBe(true);
    expect(message.calendarContent).toBeUndefined();
  });

  it("decodes a single calendar MIME part only when requested", () => {
    const content = "BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nEND:VCALENDAR";
    const message = parseMessage(
      {
        payload: {
          parts: [
            {
              mimeType: "text/calendar",
              body: { data: Buffer.from(content).toString("base64url") },
            },
          ],
        },
      },
      { includeCalendarContent: true },
    );
    expect(message.calendarContent).toBe(content);
  });

  it("rejects multiple calendar MIME parts even across nested alternatives", () => {
    const part = {
      mimeType: "text/calendar",
      body: { data: Buffer.from("BEGIN:VCALENDAR").toString("base64url") },
    };
    const message = parseMessage(
      {
        payload: {
          parts: [part, { mimeType: "multipart/alternative", parts: [part] }],
        },
      },
      { includeCalendarContent: true },
    );
    expect(message.isMeetingInvitation).toBe(false);
    expect(message.calendarContent).toBeUndefined();
  });

  it("keeps large inline images out of the downloadable attachment list", () => {
    const pdfAttachment = {
      attachmentId: "document",
      filename: "report.pdf",
      headers: {
        "content-description": "",
        "content-disposition": "attachment; filename=report.pdf",
        "content-id": "",
        "content-transfer-encoding": "base64",
        "content-type": "application/pdf",
      },
      mimeType: "application/pdf",
      size: 200_000,
    };

    const message = parseMessage({
      attachments: [inlineImage, pdfAttachment],
      headers: { date: "", subject: "" },
      id: "message-1",
      inline: [],
      threadId: "thread-1",
    } as never);

    expect(message.inline).toEqual([inlineImage]);
    expect(message.attachments).toEqual([pdfAttachment]);
    expect(message.hasAttachment).toBe(true);
  });

  it("flags attachments on metadata-only messages from the top-level MIME type", () => {
    const withAttachment = parseMessage({
      payload: { mimeType: "multipart/mixed", headers: [] },
    });
    const withoutAttachment = parseMessage({
      payload: { mimeType: "multipart/alternative", headers: [] },
    });

    expect(withAttachment.hasAttachment).toBe(true);
    expect(withoutAttachment.hasAttachment).toBe(false);
  });

  it("does not flag inline-only images as attachments", () => {
    const message = parseMessage({
      payload: {
        mimeType: "multipart/related",
        parts: [{ mimeType: "text/html" }],
      },
      inline: [inlineImage],
    } as never);

    expect(message.hasAttachment).toBe(false);
  });

  it("keeps inline-disposition PDFs in the downloadable attachment list", () => {
    const inlinePdf = {
      attachmentId: "inline-pdf",
      filename: "invoice.pdf",
      headers: {
        "content-description": "",
        "content-disposition": 'inline; filename="invoice.pdf"',
        "content-id": "<invoice@apple.local>",
        "content-transfer-encoding": "base64",
        "content-type": "application/pdf",
      },
      mimeType: "application/pdf",
      size: 42_000,
    };

    const message = parseMessage({
      attachments: [],
      inline: [inlinePdf],
      headers: { date: "", subject: "" },
      id: "message-pdf",
      threadId: "thread-1",
      payload: {
        mimeType: "multipart/mixed",
        parts: [
          {
            mimeType: "text/html",
            body: {
              data: Buffer.from("<p>See attached PDF</p>").toString(
                "base64url",
              ),
            },
          },
        ],
      },
    } as never);

    expect(message.attachments).toEqual([inlinePdf]);
    expect(message.inline).toEqual([]);
    expect(message.hasAttachment).toBe(true);
  });

  it("keeps unreferenced inline images in the downloadable attachment list", () => {
    const message = parseMessage({
      attachments: [],
      inline: [inlineImage],
      headers: { date: "", subject: "" },
      id: "message-img",
      threadId: "thread-1",
      payload: {
        mimeType: "multipart/mixed",
        parts: [
          {
            mimeType: "text/html",
            body: {
              data: Buffer.from("<p>No cid image here</p>").toString(
                "base64url",
              ),
            },
          },
        ],
      },
    } as never);

    expect(message.attachments).toEqual([inlineImage]);
    expect(message.inline).toEqual([]);
    expect(message.hasAttachment).toBe(true);
  });

  it("includes small embedded Gmail PDFs with inline disposition", () => {
    const pdfBytes = Buffer.from("%PDF-1.4\n");
    const message = parseMessage({
      id: "message-embedded-pdf",
      threadId: "thread-1",
      headers: { date: "", subject: "" },
      payload: {
        partId: "",
        mimeType: "multipart/mixed",
        parts: [
          {
            partId: "0",
            mimeType: "text/plain",
            body: { data: Buffer.from("Attached").toString("base64url") },
          },
          {
            partId: "1",
            mimeType: "application/pdf",
            filename: "small.pdf",
            headers: [
              {
                name: "Content-Disposition",
                value: 'inline; filename="small.pdf"',
              },
            ],
            body: {
              data: pdfBytes.toString("base64url"),
              size: pdfBytes.length,
            },
          },
        ],
      },
    } as never);

    expect(message.attachments).toEqual([
      expect.objectContaining({
        attachmentId: "gmail-part:1",
        filename: "small.pdf",
        mimeType: "application/pdf",
      }),
    ]);
    expect(message.inline).toEqual([]);
    expect(message.hasAttachment).toBe(true);
  });

  it("does not expose an unnamed multipart/related HTML body part with a Content-ID as an attachment", () => {
    const message = parseMessage({
      id: "message-related-html",
      threadId: "thread-1",
      headers: { date: "", subject: "" },
      payload: {
        partId: "",
        mimeType: "multipart/related",
        parts: [
          {
            partId: "0",
            mimeType: "text/html",
            headers: [{ name: "Content-ID", value: "<root-html@example.com>" }],
            body: {
              data: Buffer.from("<p>Hello world</p>").toString("base64url"),
              size: 18,
            },
          },
        ],
      },
    } as never);

    expect(message.attachments).toBeUndefined();
    expect(message.inline).toEqual([]);
    expect(message.hasAttachment).toBe(false);
  });

  it("only treats inline images as embedded when referenced by an img src attribute", () => {
    const withCommentAndLink = parseMessage({
      attachments: [],
      inline: [inlineImage],
      headers: { date: "", subject: "" },
      id: "message-cid-outside-img",
      threadId: "thread-1",
      payload: {
        mimeType: "multipart/mixed",
        parts: [
          {
            mimeType: "text/html",
            body: {
              data: Buffer.from(
                '<!-- cid:screenshot@inboxzero.local --><style>/* </stylesheet> */ <img src="cid:screenshot@inboxzero.local"></style><div title=\'<img src="cid:screenshot@inboxzero.local">\'><a href="cid:screenshot@inboxzero.local">link</a></div>',
              ).toString("base64url"),
            },
          },
        ],
      },
    } as never);
    expect(withCommentAndLink.attachments).toEqual([inlineImage]);
    expect(withCommentAndLink.inline).toEqual([]);

    const withEntityEncodedImg = parseMessage({
      attachments: [],
      inline: [inlineImage],
      headers: { date: "", subject: "" },
      id: "message-cid-entity-img",
      threadId: "thread-1",
      payload: {
        mimeType: "multipart/mixed",
        parts: [
          {
            mimeType: "text/html",
            body: {
              data: Buffer.from(
                '<p>İstanbul</p><img title="a > b" src="&#67;ID:screenshot&#64;inboxzero.local">',
              ).toString("base64url"),
            },
          },
        ],
      },
    } as never);
    expect(withEntityEncodedImg.attachments).toBeUndefined();
    expect(withEntityEncodedImg.inline).toEqual([inlineImage]);
  });

  it("keeps inline SVG images downloadable since inline preview only renders raster images", () => {
    const inlineSvg = {
      ...inlineImage,
      attachmentId: "inline-svg",
      filename: "diagram.svg",
      mimeType: "image/svg+xml",
    };
    const message = parseMessage({
      attachments: [],
      inline: [inlineSvg],
      headers: { date: "", subject: "" },
      id: "message-inline-svg",
      threadId: "thread-1",
      payload: {
        mimeType: "multipart/mixed",
        parts: [
          {
            mimeType: "text/html",
            body: {
              data: Buffer.from(
                '<img src="cid:screenshot@inboxzero.local">',
              ).toString("base64url"),
            },
          },
        ],
      },
    } as never);

    expect(message.attachments).toEqual([inlineSvg]);
    expect(message.inline).toEqual([]);
  });

  it("marks promoted Gmail cid parts without Content-Disposition as inline so Drive filing excludes them", () => {
    const svgBytes = Buffer.from("<svg></svg>");
    const message = parseMessage({
      id: "message-cid-no-disp",
      threadId: "thread-1",
      headers: { date: "", subject: "" },
      payload: {
        partId: "",
        mimeType: "multipart/related",
        parts: [
          {
            partId: "0",
            mimeType: "text/html",
            body: {
              data: Buffer.from('<img src="cid:logo@example.com">').toString(
                "base64url",
              ),
            },
          },
          {
            partId: "1",
            mimeType: "image/svg+xml",
            filename: "logo.svg",
            headers: [{ name: "Content-ID", value: "<logo@example.com>" }],
            body: {
              data: svgBytes.toString("base64url"),
              size: svgBytes.length,
            },
          },
        ],
      },
    } as never);

    expect(message.attachments).toEqual([
      expect.objectContaining({
        attachmentId: "gmail-part:1",
        headers: expect.objectContaining({
          "content-disposition": "inline",
        }),
      }),
    ]);
  });

  it("scans unterminated style and img tags in linear time", () => {
    const pathologicalHtml = `${"<style>".repeat(10_000)}${"<img src='x' ".repeat(10_000)}`;
    const start = performance.now();
    const message = parseMessage({
      attachments: [],
      inline: [inlineImage],
      headers: { date: "", subject: "" },
      id: "message-pathological",
      threadId: "thread-1",
      payload: {
        mimeType: "multipart/mixed",
        parts: [
          {
            mimeType: "text/html",
            body: {
              data: Buffer.from(pathologicalHtml).toString("base64url"),
            },
          },
        ],
      },
    } as never);
    const elapsedMs = performance.now() - start;

    expect(message.attachments).toEqual([inlineImage]);
    expect(elapsedMs).toBeLessThan(200);
  });
});

describe("getMessagesBatch", () => {
  const logger = createTestLogger();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("should retry on retryable 403 error (rate limit)", async () => {
    const messageIds = ["id1"];
    const accessToken = "token";

    // First attempt fails with rate limit
    // Second attempt succeeds
    vi.mocked(getBatch)
      .mockResolvedValueOnce([
        {
          error: {
            code: 403,
            message: "Rate limit exceeded",
            errors: [{ reason: "rateLimitExceeded" }],
            status: "PERMISSION_DENIED",
          },
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "id1",
          threadId: "thread1",
          payload: { headers: [] },
        },
      ]);

    const result = await getMessagesBatch({ messageIds, accessToken, logger });

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe("id1");
    expect(getBatch).toHaveBeenCalledTimes(2);
  });

  it("should not retry on non-retryable 403 error (insufficient permissions)", async () => {
    const messageIds = ["id1"];
    const accessToken = "token";

    vi.mocked(getBatch).mockResolvedValueOnce([
      {
        error: {
          code: 403,
          message: "Insufficient Permission",
          errors: [{ reason: "insufficientPermissions" }],
          status: "PERMISSION_DENIED",
        },
      },
    ]);

    const result = await getMessagesBatch({ messageIds, accessToken, logger });

    expect(result).toHaveLength(0);
    expect(getBatch).toHaveBeenCalledTimes(1);
  });

  it("should retry on generic retryable errors", async () => {
    const messageIds = ["id1"];
    const accessToken = "token";

    vi.mocked(getBatch)
      .mockResolvedValueOnce([
        {
          error: {
            code: 500,
            message: "Internal Server Error",
            errors: [],
            status: "INTERNAL",
          },
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "id1",
          threadId: "thread1",
          payload: { headers: [] },
        },
      ]);

    const result = await getMessagesBatch({ messageIds, accessToken, logger });

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe("id1");
    expect(getBatch).toHaveBeenCalledTimes(2);
  });

  it("uses conservative sequential initial Gmail batches", async () => {
    const messageIds = Array.from(
      { length: 100 },
      (_, index) => `id${index + 1}`,
    );
    const accessToken = "token";
    let activeBatchRequests = 0;
    let maxActiveBatchRequests = 0;

    vi.mocked(getBatch).mockImplementation(async (ids) => {
      activeBatchRequests++;
      maxActiveBatchRequests = Math.max(
        maxActiveBatchRequests,
        activeBatchRequests,
      );
      await Promise.resolve();
      activeBatchRequests--;

      return ids.map((id) => ({
        id,
        threadId: `${id}-thread`,
        payload: { headers: [] },
      }));
    });

    const result = await getMessagesBatch({ messageIds, accessToken, logger });

    expect(result).toHaveLength(100);
    expect(vi.mocked(getBatch).mock.calls.map(([ids]) => ids.length)).toEqual([
      25, 25, 25, 25,
    ]);
    expect(maxActiveBatchRequests).toBe(1);
  });

  it("retries only rate-limited items in smaller sequential batches", async () => {
    const messageIds = Array.from(
      { length: 55 },
      (_, index) => `id${index + 1}`,
    );
    const accessToken = "token";
    const warnSpy = vi.spyOn(logger, "warn");
    vi.spyOn(Math, "random").mockReturnValue(0.5);

    vi.mocked(getBatch)
      .mockResolvedValueOnce(
        messageIds.slice(0, 25).map((id, index) =>
          index < 10
            ? {
                id,
                threadId: `${id}-thread`,
                payload: { headers: [] },
              }
            : {
                error: {
                  code: 429,
                  message: "Too many concurrent requests for user",
                  errors: [{ reason: "rateLimitExceeded" }],
                  status: "RESOURCE_EXHAUSTED",
                },
              },
        ),
      )
      .mockResolvedValueOnce(
        messageIds.slice(10, 20).map((id) => ({
          id,
          threadId: `${id}-thread`,
          payload: { headers: [] },
        })),
      )
      .mockResolvedValueOnce(
        messageIds.slice(20, 25).map((id) => ({
          id,
          threadId: `${id}-thread`,
          payload: { headers: [] },
        })),
      )
      .mockResolvedValueOnce(
        messageIds.slice(25, 50).map((id) => ({
          id,
          threadId: `${id}-thread`,
          payload: { headers: [] },
        })),
      )
      .mockResolvedValueOnce(
        messageIds.slice(50).map((id) => ({
          id,
          threadId: `${id}-thread`,
          payload: { headers: [] },
        })),
      );

    const result = await getMessagesBatch({ messageIds, accessToken, logger });

    expect(result).toHaveLength(55);
    expect(getBatch).toHaveBeenCalledTimes(5);
    expect(vi.mocked(getBatch).mock.calls.map(([ids]) => ids.length)).toEqual([
      25, 10, 5, 25, 5,
    ]);
    expect(
      warnSpy.mock.calls.filter(
        ([message]) => message === "Retrying Gmail batch items",
      ),
    ).toEqual([
      [
        "Retrying Gmail batch items",
        {
          batchSize: 25,
          rateLimitedItemCount: 15,
          retryableItemCount: 15,
          retryCount: 1,
        },
      ],
    ]);
    expect(sleep).toHaveBeenCalledWith(1500);
  });

  it("keeps non-rate-limited failures separate from smaller rate-limit retries", async () => {
    const messageIds = Array.from(
      { length: 25 },
      (_, index) => `id${index + 1}`,
    );
    const accessToken = "token";

    vi.mocked(getBatch)
      .mockResolvedValueOnce(
        messageIds.map((id, index) => {
          if (index < 10) {
            return {
              id,
              threadId: `${id}-thread`,
              payload: { headers: [] },
            };
          }

          return {
            error:
              index < 22
                ? {
                    code: 500,
                    message: "Backend error",
                    errors: [{ reason: "backendError" }],
                    status: "INTERNAL",
                  }
                : {
                    code: 429,
                    message: "Too many concurrent requests for user",
                    errors: [{ reason: "rateLimitExceeded" }],
                    status: "RESOURCE_EXHAUSTED",
                  },
          };
        }),
      )
      .mockResolvedValueOnce(
        messageIds.slice(10, 22).map((id) => ({
          id,
          threadId: `${id}-thread`,
          payload: { headers: [] },
        })),
      )
      .mockResolvedValueOnce(
        messageIds.slice(22).map((id) => ({
          id,
          threadId: `${id}-thread`,
          payload: { headers: [] },
        })),
      );

    const result = await getMessagesBatch({ messageIds, accessToken, logger });

    expect(result).toHaveLength(25);
    expect(vi.mocked(getBatch).mock.calls.map(([ids]) => ids)).toEqual([
      messageIds,
      messageIds.slice(10, 22),
      messageIds.slice(22),
    ]);
  });

  it("throws when rate-limited batch items exhaust all retries", async () => {
    const rateLimitError = {
      error: {
        code: 429,
        message: "Too many concurrent requests for user",
        errors: [{ reason: "rateLimitExceeded" }],
        status: "RESOURCE_EXHAUSTED",
      },
    };

    vi.mocked(getBatch)
      .mockResolvedValueOnce([
        {
          id: "id1",
          threadId: "thread1",
          payload: { headers: [] },
        },
        rateLimitError,
      ])
      .mockResolvedValue([rateLimitError]);

    await expect(
      getMessagesBatch({
        messageIds: ["id1", "id2"],
        accessToken: "token",
        logger,
      }),
    ).rejects.toMatchObject({
      message: "Too many concurrent requests for user",
      cause: {
        code: 429,
        errors: [{ reason: "rateLimitExceeded" }],
      },
    });

    expect(getBatch).toHaveBeenCalledTimes(4);
    expect(sleep).toHaveBeenCalledTimes(3);
  });
});

describe("hasPreviousCommunicationsWithSenderOrDomain", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("counts prior sent history for public-email senders by searching both from and to", async () => {
    const listMessages = vi.fn().mockResolvedValue({
      data: {
        messages: [
          { id: "current-message", threadId: "thread-1" },
          { id: "prior-sent-message", threadId: "thread-2" },
        ],
      },
    });
    const gmail = {
      users: {
        messages: {
          list: listMessages,
        },
      },
    } as any;
    const date = new Date("2026-04-22T12:34:56.789Z");
    const beforeTimestamp = Math.floor(date.getTime() / 1000);

    const result = await hasPreviousCommunicationsWithSenderOrDomain(gmail, {
      from: "mutual.contact@gmail.com",
      date,
      messageId: "current-message",
    });

    expect(result).toBe(true);
    expect(listMessages).toHaveBeenCalledWith({
      userId: "me",
      maxResults: 4,
      q: `(from:mutual.contact@gmail.com OR to:mutual.contact@gmail.com) before:${beforeTimestamp}`,
      pageToken: undefined,
      labelIds: undefined,
    });
  });

  it("searches company senders by domain and ignores the current message", async () => {
    const listMessages = vi.fn().mockResolvedValue({
      data: {
        messages: [{ id: "current-message", threadId: "thread-1" }],
      },
    });
    const gmail = {
      users: {
        messages: {
          list: listMessages,
        },
      },
    } as any;
    const date = new Date("2026-04-22T12:34:56.789Z");
    const beforeTimestamp = Math.floor(date.getTime() / 1000);

    const result = await hasPreviousCommunicationsWithSenderOrDomain(gmail, {
      from: "introducer@acme.example",
      date,
      messageId: "current-message",
    });

    expect(result).toBe(false);
    expect(listMessages).toHaveBeenCalledWith({
      userId: "me",
      maxResults: 4,
      q: `(from:acme.example OR to:acme.example) before:${beforeTimestamp}`,
      pageToken: undefined,
      labelIds: undefined,
    });
  });
});

describe("getRawMessagePrefix", () => {
  const gmailWith = (sizeEstimate: number, raw: string) => {
    const get = vi.fn(async ({ format }: { format: string }) =>
      format === "minimal"
        ? { data: { sizeEstimate } }
        : { data: { raw: Buffer.from(raw).toString("base64url") } },
    );
    return { gmail: { users: { messages: { get } } } as never, get };
  };

  it("returns the first maxBytes of the source and its full size", async () => {
    const { gmail } = gmailWith(5000, "x".repeat(5000));
    const result = await getRawMessagePrefix("m1", 1000, gmail);
    expect(result.source).toHaveLength(1000);
    expect(result).toMatchObject({ sizeBytes: 5000, truncated: true });
  });

  it("refuses a message too large to download whole", async () => {
    const { gmail, get } = gmailWith(30_000_000, "");
    await expect(getRawMessagePrefix("m1", 1000, gmail)).rejects.toThrow(
      "about 30 MB",
    );
    expect(get).toHaveBeenCalledTimes(1);
  });
});
