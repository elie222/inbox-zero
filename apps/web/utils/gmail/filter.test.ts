import { beforeEach, describe, expect, it, vi } from "vitest";
import { createScopedLogger } from "@/utils/logger";
import { SafeError } from "@/utils/error";
import {
  createBlockFilter,
  createFilter,
  hasFilter,
} from "@/utils/gmail/filter";

vi.mock("@/utils/gmail/retry", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/utils/gmail/retry")>();

  return {
    ...original,
    withGmailRetry: <T>(operation: () => Promise<T>) => operation(),
  };
});

const logger = createScopedLogger("gmail-filter-test");

describe("createFilter", () => {
  const create = vi.fn();
  const list = vi.fn();
  const gmail = {
    users: {
      settings: {
        filters: { create, list },
      },
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("does not make a filter-list request after a rate-limit error", async () => {
    create.mockRejectedValue(
      Object.assign(new Error("Provider request was throttled"), {
        response: {
          status: 403,
          data: {
            error: {
              errors: [{ reason: "rateLimitExceeded" }],
            },
          },
        },
      }),
    );

    await expect(
      createFilter({
        gmail: gmail as never,
        from: "sender@example.com",
        logger,
      }),
    ).rejects.toThrow("Provider request was throttled");

    expect(list).not.toHaveBeenCalled();
  });

  it("still diagnoses the Gmail filter limit for other eligible errors", async () => {
    create.mockRejectedValue(
      Object.assign(new Error("Filter creation failed"), {
        response: { status: 400 },
      }),
    );
    list.mockResolvedValue({
      data: { filter: Array.from({ length: 990 }, (_, index) => ({ index })) },
    });

    await expect(
      createFilter({
        gmail: gmail as never,
        from: "sender@example.com",
        logger,
      }),
    ).rejects.toThrow(SafeError);

    expect(list).toHaveBeenCalledOnce();
  });
});

describe("createBlockFilter", () => {
  const create = vi.fn();
  const list = vi.fn();
  const gmail = { users: { settings: { filters: { create, list } } } };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("sends future mail out of the inbox into Trash and returns the filter ID", async () => {
    create.mockResolvedValue({ status: 200, data: { id: "filter-1" } });

    await expect(
      createBlockFilter({
        gmail: gmail as never,
        from: "@example.com",
        logger,
      }),
    ).resolves.toEqual({ filterId: "filter-1" });

    expect(create).toHaveBeenCalledWith({
      userId: "me",
      requestBody: {
        criteria: { from: "@example.com" },
        action: { addLabelIds: ["TRASH"], removeLabelIds: ["INBOX"] },
      },
    });
    expect(list).not.toHaveBeenCalled();
  });

  it("finds the existing filter's ID when Gmail reports a duplicate", async () => {
    create.mockRejectedValue(new Error("Filter already exists"));
    list.mockResolvedValue({
      data: {
        filter: [
          {
            id: "archive-only",
            criteria: { from: "sender@example.com" },
            action: { removeLabelIds: ["INBOX"] },
          },
          {
            id: "block",
            criteria: { from: "Sender@Example.com" },
            action: { addLabelIds: ["TRASH"], removeLabelIds: ["INBOX"] },
          },
        ],
      },
    });

    await expect(
      createBlockFilter({
        gmail: gmail as never,
        from: "sender@example.com",
        logger,
      }),
    ).resolves.toEqual({ filterId: "block" });
  });
});

describe("hasFilter (Gmail)", () => {
  it("is true while the filter exists and false once Gmail reports it gone", async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce({ data: { id: "filter-1" } })
      .mockRejectedValueOnce(
        Object.assign(new Error("Not Found"), { code: 404 }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error("Backend"), { code: 500 }),
      );
    const gmail = { users: { settings: { filters: { get } } } } as never;

    await expect(hasFilter({ gmail, id: "filter-1" })).resolves.toBe(true);
    await expect(hasFilter({ gmail, id: "filter-1" })).resolves.toBe(false);
    await expect(hasFilter({ gmail, id: "filter-1" })).rejects.toThrow(
      "Backend",
    );
    expect(get).toHaveBeenCalledWith({ userId: "me", id: "filter-1" });
  });
});
