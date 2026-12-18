import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";
import { GET } from "./route";

const getAwaitingReplyMessages = vi.hoisted(() => vi.fn());

vi.mock("@/utils/reply-tracker/awaiting-reply-messages", () => ({
  getAwaitingReplyMessages,
}));

vi.mock("@/utils/middleware", async () => {
  const { createWithEmailAccountTestMiddleware } = await vi.importActual<
    typeof import("@/__tests__/helpers")
  >("@/__tests__/helpers");
  return createWithEmailAccountTestMiddleware();
});

it("returns the signed-in account's awaiting-reply messages", async () => {
  getAwaitingReplyMessages.mockResolvedValue({
    trackingEnabled: true,
    messageIds: ["m-1"],
  });

  const response = await GET(
    new NextRequest("http://localhost/api/user/awaiting-reply"),
    { params: Promise.resolve({}) },
  );

  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toEqual({
    trackingEnabled: true,
    messageIds: ["m-1"],
  });
  expect(getAwaitingReplyMessages).toHaveBeenCalledWith("email-account-1");
});
