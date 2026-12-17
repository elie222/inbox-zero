import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createScopedLogger } from "@/utils/logger";
import { createEmailProvider } from "@/utils/email/provider";
import { listRecentOpens } from "@/utils/email/sent-message-open/recent-opens";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));
vi.mock(
  "@/utils/email/sent-message-open/recent-opens",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/utils/email/sent-message-open/recent-opens")
    >()),
    listRecentOpens: vi.fn(),
  }),
);
vi.mock("@/utils/middleware", () => ({
  withEmailAccount:
    (_name: string, handler: (request: NextRequest) => Promise<Response>) =>
    (request: NextRequest) =>
      handler(
        Object.assign(request, {
          auth: { emailAccountId: "email-account-1", userId: "user-1" },
          logger: createScopedLogger("test"),
        }),
      ),
}));

import { GET } from "./route";

describe("GET /api/user/sent-message-opens/recent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(listRecentOpens).mockResolvedValue({
      readStatusEnabled: true,
      opens: [],
    });
  });

  it("returns the account's recent opens", async () => {
    const response = await GET(
      new NextRequest(
        "http://localhost/api/user/sent-message-opens/recent?limit=20",
      ),
      {} as never,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      readStatusEnabled: true,
      opens: [],
    });
    expect(listRecentOpens).toHaveBeenCalledWith(
      expect.objectContaining({ emailAccountId: "email-account-1", limit: 20 }),
    );
  });

  it("rejects a limit out of range", async () => {
    const response = await GET(
      new NextRequest(
        "http://localhost/api/user/sent-message-opens/recent?limit=5000",
      ),
      {} as never,
    );

    expect(response.status).toBe(400);
    expect(listRecentOpens).not.toHaveBeenCalled();
  });

  it("opens the mailbox only when an older message needs reading", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      account: { provider: "google" },
    } as never);
    vi.mocked(createEmailProvider).mockResolvedValue("provider" as never);

    await GET(
      new NextRequest("http://localhost/api/user/sent-message-opens/recent"),
      {} as never,
    );
    expect(createEmailProvider).not.toHaveBeenCalled();

    const { getProvider } = vi.mocked(listRecentOpens).mock.calls[0][0];
    await expect(getProvider?.()).resolves.toBe("provider");
    expect(createEmailProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "email-account-1",
        provider: "google",
      }),
    );
  });
});
