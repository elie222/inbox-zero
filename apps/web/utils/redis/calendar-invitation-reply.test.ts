import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { redis } from "@/utils/redis";
import {
  markInvitationReplySent,
  wasInvitationReplySent,
} from "./calendar-invitation-reply";

vi.mock("@/env", () => ({
  env: {
    REDIS_HTTP_URL: "https://redis.test",
    REDIS_HTTP_TOKEN: "test-token",
  },
}));

vi.mock("@/utils/redis", () => ({
  redis: {
    get: vi.fn(),
    set: vi.fn(),
  },
}));

const logger = createTestLogger();
const reply = {
  emailAccountId: "acct-1",
  messageId: "msg-1",
  response: "accepted",
};

describe("calendar invitation reply marker", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("stores the response just sent under one key per invitation email", async () => {
    await markInvitationReplySent(reply, logger);

    expect(redis.set).toHaveBeenCalledWith(
      "calendar-invitation-reply:acct-1:msg-1",
      "accepted",
      { ex: 24 * 60 * 60 },
    );
  });

  it("reports a reply as sent only when the last one sent matches", async () => {
    vi.mocked(redis.get).mockResolvedValue("accepted");
    await expect(wasInvitationReplySent(reply, logger)).resolves.toBe(true);
    expect(redis.get).toHaveBeenCalledWith(
      "calendar-invitation-reply:acct-1:msg-1",
    );

    vi.mocked(redis.get).mockResolvedValue("declined");
    await expect(wasInvitationReplySent(reply, logger)).resolves.toBe(false);

    vi.mocked(redis.get).mockResolvedValue(null);
    await expect(wasInvitationReplySent(reply, logger)).resolves.toBe(false);
  });

  it("treats a failed read as not sent", async () => {
    vi.mocked(redis.get).mockRejectedValue(new Error("redis down"));
    await expect(wasInvitationReplySent(reply, logger)).resolves.toBe(false);
  });
});
