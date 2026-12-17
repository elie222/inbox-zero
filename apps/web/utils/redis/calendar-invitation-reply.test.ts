import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { redis } from "@/utils/redis";
import {
  claimInvitationReply,
  recordInvitationReply,
} from "./calendar-invitation-reply";

vi.mock("@/env", () => ({
  env: {
    REDIS_HTTP_URL: "https://redis.test",
    REDIS_HTTP_TOKEN: "test-token",
  },
}));

vi.mock("@/utils/redis", () => ({
  redis: {
    set: vi.fn(),
    eval: vi.fn(),
    del: vi.fn(),
  },
}));

const logger = createTestLogger();
const reply = {
  emailAccountId: "acct-1",
  messageId: "msg-1",
  response: "accepted",
};
const key = "calendar-invitation-reply:acct-1:msg-1";

describe("calendar invitation reply claim", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("stores the response and reads the earlier one in one atomic write", async () => {
    vi.mocked(redis.set).mockResolvedValue(null);

    const claim = await claimInvitationReply(reply, logger);

    expect(claim.claimed).toBe(true);
    expect(redis.set).toHaveBeenCalledWith(key, "accepted", {
      ex: 24 * 60 * 60,
      get: true,
    });
  });

  it("refuses the claim only when the same response was stored before", async () => {
    vi.mocked(redis.set).mockResolvedValue("accepted");
    await expect(claimInvitationReply(reply, logger)).resolves.toEqual({
      claimed: false,
    });

    vi.mocked(redis.set).mockResolvedValue("declined");
    await expect(claimInvitationReply(reply, logger)).resolves.toMatchObject({
      claimed: true,
    });
  });

  it("puts the earlier response back on release, only while its claim holds", async () => {
    vi.mocked(redis.set).mockResolvedValue("declined");
    const claim = await claimInvitationReply(reply, logger);
    if (!claim.claimed) throw new Error("expected a claim");

    await claim.release();

    expect(redis.eval).toHaveBeenCalledWith(
      expect.stringContaining('redis.call("GET", KEYS[1]) ~= ARGV[1]'),
      [key],
      ["accepted", "declined", String(24 * 60 * 60)],
    );
  });

  it("lets the call send when Redis fails, clearing the earlier answer", async () => {
    vi.mocked(redis.set).mockRejectedValue(new Error("redis down"));
    await expect(claimInvitationReply(reply, logger)).resolves.toMatchObject({
      claimed: true,
    });
    expect(redis.del).toHaveBeenCalledWith(key);
  });

  it("still lets the call send when clearing the earlier answer fails too", async () => {
    vi.mocked(redis.set).mockRejectedValue(new Error("redis down"));
    vi.mocked(redis.del).mockRejectedValue(new Error("redis down"));
    await expect(claimInvitationReply(reply, logger)).resolves.toMatchObject({
      claimed: true,
    });
  });

  it("records a response sent through the calendar, clearing it when that fails", async () => {
    vi.mocked(redis.set).mockResolvedValue("OK");
    await recordInvitationReply(reply, logger);
    expect(redis.set).toHaveBeenCalledWith(key, "accepted", {
      ex: 24 * 60 * 60,
    });
    expect(redis.del).not.toHaveBeenCalled();

    vi.mocked(redis.set).mockRejectedValue(new Error("redis down"));
    await recordInvitationReply(reply, logger);
    expect(redis.del).toHaveBeenCalledWith(key);
  });
});
