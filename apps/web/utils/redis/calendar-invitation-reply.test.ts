import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

const now = Date.UTC(2026, 11, 17, 12);

describe("calendar invitation reply claim", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(Date, "now").mockReturnValue(now);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("claims in one script call, passing a fresh attempt ID with the answer and the time", async () => {
    vi.mocked(redis.eval).mockResolvedValue(0);

    const first = await claimInvitationReply(reply, logger);
    const second = await claimInvitationReply(reply, logger);

    expect(first.status).toBe("claimed");
    expect(second.status).toBe("claimed");
    const calls = vi.mocked(redis.eval).mock.calls;
    expect(calls[0]).toEqual([
      expect.stringContaining("-- claim"),
      [key],
      [expect.any(String), "accepted", String(5 * 60), String(now)],
    ]);
    expect(calls[0][2][0]).not.toBe(calls[1][2][0]);
  });

  it("tells a finished send from one still under way", async () => {
    vi.mocked(redis.eval).mockResolvedValue(1);
    await expect(claimInvitationReply(reply, logger)).resolves.toEqual({
      status: "sent",
    });

    vi.mocked(redis.eval).mockResolvedValue(2);
    await expect(claimInvitationReply(reply, logger)).resolves.toEqual({
      status: "pending",
    });
  });

  it("settles and releases only with its own attempt ID", async () => {
    // The time lets a release put back the answer last sent until the end
    // of its own 24 hours, not 24 hours from the failed send.
    vi.mocked(redis.eval).mockResolvedValue(0);
    const claim = await claimInvitationReply(reply, logger);
    if (claim.status !== "claimed") throw new Error("expected a claim");
    const attempt = vi.mocked(redis.eval).mock.calls[0][2][0];

    await claim.markSent();
    await claim.release();

    expect(redis.eval).toHaveBeenCalledWith(
      expect.stringContaining("-- mark sent"),
      [key],
      [attempt, "accepted", String(24 * 60 * 60), String(now)],
    );
    expect(redis.eval).toHaveBeenCalledWith(
      expect.stringContaining("-- release"),
      [key],
      [attempt, String(now)],
    );
  });

  it("lets the call send when Redis fails, clearing the earlier answer", async () => {
    vi.mocked(redis.eval).mockRejectedValue(new Error("redis down"));
    await expect(claimInvitationReply(reply, logger)).resolves.toMatchObject({
      status: "claimed",
    });
    expect(redis.del).toHaveBeenCalledWith(key);
  });

  it("still lets the call send when clearing the earlier answer fails too", async () => {
    vi.mocked(redis.eval).mockRejectedValue(new Error("redis down"));
    vi.mocked(redis.del).mockRejectedValue(new Error("redis down"));
    await expect(claimInvitationReply(reply, logger)).resolves.toMatchObject({
      status: "claimed",
    });
  });

  it("records a response sent through the calendar apart from an emailed one, clearing it when that fails", async () => {
    vi.mocked(redis.set).mockResolvedValue("OK");
    await recordInvitationReply(reply, logger);
    // Only "sent" answers are reported as already emailed, so the same
    // answer asked for by email later is still emailed.
    expect(redis.set).toHaveBeenCalledWith(key, "calendar::accepted", {
      ex: 24 * 60 * 60,
    });
    expect(redis.del).not.toHaveBeenCalled();

    vi.mocked(redis.set).mockRejectedValue(new Error("redis down"));
    await recordInvitationReply(reply, logger);
    expect(redis.del).toHaveBeenCalledWith(key);
  });
});
