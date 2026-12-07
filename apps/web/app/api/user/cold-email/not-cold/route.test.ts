import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SafeError } from "@/utils/error";

const { mockMarkNotCold, mockEmailProvider } = vi.hoisted(() => ({
  mockMarkNotCold: vi.fn(),
  mockEmailProvider: { name: "google" },
}));

vi.mock("@/utils/cold-email/mark-not-cold", () => ({
  markSenderNotCold: mockMarkNotCold,
}));
vi.mock("@/utils/middleware", async () => {
  const { createWithEmailProviderTestMiddleware } = await vi.importActual<
    typeof import("@/__tests__/helpers")
  >("@/__tests__/helpers");

  return createWithEmailProviderTestMiddleware(mockEmailProvider, {
    handleSafeErrors: true,
    auth: {
      userId: "test-user",
      emailAccountId: "authenticated-mailbox",
      email: "user@example.com",
    },
  });
});

import { POST } from "./route";

function post(body: unknown) {
  return POST(
    new NextRequest("http://localhost/api/user/cold-email/not-cold", {
      method: "POST",
      body: JSON.stringify(body),
    }),
    {} as never,
  );
}

describe("POST /api/user/cold-email/not-cold", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockMarkNotCold.mockResolvedValue({ senderEmail: "cold@example.com" });
  });

  it("marks the flagged sender not cold with the request's mailbox", async () => {
    const response = await post({
      senderId: "flagged-sender",
      emailAccountId: "different-mailbox",
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      senderEmail: "cold@example.com",
    });
    expect(mockMarkNotCold).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "authenticated-mailbox",
        senderId: "flagged-sender",
      }),
    );
    const { getEmailProvider } = mockMarkNotCold.mock.calls[0][0];
    await expect(getEmailProvider()).resolves.toBe(mockEmailProvider);
  });

  it("reports an unknown sender as not found", async () => {
    mockMarkNotCold.mockRejectedValue(
      new SafeError("Cold email sender not found", 404),
    );

    const response = await post({ senderId: "someone-else" });

    expect(response.status).toBe(404);
  });
});
