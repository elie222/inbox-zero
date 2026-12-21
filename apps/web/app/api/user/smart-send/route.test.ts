import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EMAIL_ACCOUNT_HEADER } from "@/utils/config";
import { POST } from "./route";

const getSmartSendSuggestion = vi.hoisted(() => vi.fn());
const authMock = vi.hoisted(() => vi.fn());
const getEmailAccountMock = vi.hoisted(() => vi.fn());

vi.mock("@/utils/smart-send/suggest", () => ({ getSmartSendSuggestion }));
vi.mock("@/utils/auth", () => ({ auth: authMock }));
vi.mock("@/utils/redis/account-validation", () => ({
  getEmailAccount: getEmailAccountMock,
}));
vi.mock("@/utils/prisma");

function post(body: unknown) {
  return POST(
    new NextRequest("http://127.0.0.1/api/user/smart-send", {
      method: "POST",
      headers: new Headers({
        "content-type": "application/json",
        cookie: "better-auth.session_token=session",
        [EMAIL_ACCOUNT_HEADER]: "account-1",
      }),
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({}) },
  );
}

describe("POST /api/user/smart-send", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authMock.mockResolvedValue({ user: { id: "user-1" } });
    getEmailAccountMock.mockResolvedValue("owner@example.com");
  });

  it("returns the shared helper's suggestion for the account", async () => {
    getSmartSendSuggestion.mockResolvedValue({
      sendAt: new Date("2026-12-17T09:00:00.000Z"),
      reason: "They usually reply between 10:00 and 11:00",
      source: "history",
    });

    const response = await post({
      recipients: ["client@example.com"],
      timeZone: "Europe/Berlin",
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      sendAt: "2026-12-17T09:00:00.000Z",
      source: "history",
    });
    expect(getSmartSendSuggestion).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "account-1",
        recipients: ["client@example.com"],
        timeZone: "Europe/Berlin",
      }),
    );
  });

  it("rejects a request without recipients", async () => {
    const response = await post({ recipients: [] });
    expect(response.status).toBe(400);
    expect(getSmartSendSuggestion).not.toHaveBeenCalled();
  });
});
