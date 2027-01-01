import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  exchangeAuthorization,
  refreshAuthorization,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { acquireOwnedLock, clearOwnedLock } from "@/utils/redis/owned-lock";
import prisma from "@/utils/__mocks__/prisma";
import { MCP_INTEGRATIONS } from "./integrations";
import { getAuthToken, handleOAuthCallback } from "./oauth";

vi.mock("@/utils/prisma");
vi.mock("@/env", () => ({
  env: {
    REDIS_HTTP_URL: "https://redis.example.com",
    REDIS_HTTP_TOKEN: "test",
  },
}));
vi.mock("@/utils/redis/owned-lock", () => ({
  acquireOwnedLock: vi.fn(),
  clearOwnedLock: vi.fn(),
}));
vi.mock("@modelcontextprotocol/sdk/client/auth.js", () => ({
  exchangeAuthorization: vi.fn(),
  refreshAuthorization: vi.fn(),
}));

const notionIntegration = { ...MCP_INTEGRATIONS.notion, isCustom: false };

describe("OAuth grant replacement", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    prisma.mcpIntegration.findUnique.mockResolvedValue({
      id: "integration-1",
      oauthClientId: "client-id",
      registeredServerUrl: "https://mcp.notion.com",
      registeredAuthorizationUrl: "https://mcp.notion.com/authorize",
      registeredTokenUrl: "https://mcp.notion.com/token",
    } as never);
    prisma.mcpIntegration.upsert.mockResolvedValue({
      id: "integration-1",
    } as never);
    let connection: Record<string, unknown> = {
      id: "connection-1",
      emailAccountId: "mailbox-1",
      accessToken: "old-account-access",
      refreshToken: "old-account-refresh",
      updatedAt: new Date(500),
      expiresAt: new Date(0),
      isActive: true,
    };
    prisma.mcpConnection.findFirst.mockImplementation(
      async () => connection as never,
    );
    prisma.mcpConnection.upsert.mockImplementation(async ({ update }) => {
      for (const [key, value] of Object.entries(update)) {
        if (value !== undefined) connection[key] = value;
      }
      return connection as never;
    });
    prisma.mcpConnection.update.mockImplementation(async ({ data }) => {
      connection = { ...connection, ...data };
      return connection as never;
    });
    vi.mocked(refreshAuthorization).mockResolvedValue({
      access_token: "refreshed-old-account-access",
      token_type: "Bearer",
      expires_in: 3600,
    });
  });

  it("shares one Atomic Mail refresh across concurrent requests", async () => {
    let locked = false;
    vi.mocked(acquireOwnedLock).mockImplementation(async () => {
      if (locked) return null;
      locked = true;
      return "owner";
    });
    vi.mocked(clearOwnedLock).mockImplementation(async () => {
      locked = false;
      return true;
    });
    const request = {
      integration: { ...MCP_INTEGRATIONS.atomicmail, isCustom: false },
      emailAccountId: "mailbox-1",
    };
    const tokens = await Promise.all([
      getAuthToken(request),
      getAuthToken(request),
    ]);
    expect(tokens).toEqual([
      "refreshed-old-account-access",
      "refreshed-old-account-access",
    ]);
    expect(refreshAuthorization).toHaveBeenCalledTimes(1);
    expect(clearOwnedLock).toHaveBeenCalledWith({
      key: "mcp:refresh:connection-1",
      lockToken: "owner",
    });
    expect(locked).toBe(false);
  });

  it("uses the grant saved by another worker while waiting for the lock", async () => {
    vi.mocked(clearOwnedLock).mockResolvedValue(true);
    vi.mocked(acquireOwnedLock)
      .mockResolvedValueOnce(null)
      .mockImplementationOnce(async () => {
        prisma.mcpConnection.findFirst.mockResolvedValueOnce({
          accessToken: "other-worker-token",
          refreshToken: "rotated",
          expiresAt: new Date(Date.now() + 900_000),
        } as never);
        return "owner";
      });

    await expect(
      getAuthToken({
        integration: { ...MCP_INTEGRATIONS.atomicmail, isCustom: false },
        emailAccountId: "mailbox-1",
      }),
    ).resolves.toBe("other-worker-token");
    expect(refreshAuthorization).not.toHaveBeenCalled();
    expect(clearOwnedLock).toHaveBeenCalledTimes(1);
  });

  it("waits for a slow refresh and reuses the saved token after 7 seconds", async () => {
    vi.useFakeTimers();
    try {
      const start = Date.now();
      vi.mocked(clearOwnedLock).mockResolvedValue(true);
      vi.mocked(acquireOwnedLock).mockImplementation(async () => {
        if (Date.now() - start < 7000) return null;
        prisma.mcpConnection.findFirst.mockResolvedValueOnce({
          accessToken: "rotated-access",
          expiresAt: new Date(Date.now() + 900_000),
        } as never);
        return "owner";
      });
      const result = expect(
        getAuthToken({
          integration: { ...MCP_INTEGRATIONS.atomicmail, isCustom: false },
          emailAccountId: "mailbox-1",
        }),
      ).resolves.toBe("rotated-access");
      await vi.advanceTimersByTimeAsync(10_000);
      await result;
      expect(refreshAuthorization).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels the token request before the refresh lock expires", async () => {
    vi.mocked(acquireOwnedLock).mockResolvedValue("owner");
    vi.mocked(clearOwnedLock).mockResolvedValue(true);
    const request = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(request.signal);
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (_, init) => {
        request.abort(new Error("refresh deadline"));
        init?.signal?.throwIfAborted();
        throw new Error("Missing token request signal");
      });
    vi.mocked(refreshAuthorization).mockImplementationOnce(
      async (url, options) => {
        await options.fetchFn?.(url);
        throw new Error("Missing refresh fetch");
      },
    );
    try {
      await expect(
        getAuthToken({
          integration: { ...MCP_INTEGRATIONS.atomicmail, isCustom: false },
          emailAccountId: "mailbox-1",
        }),
      ).rejects.toThrow("refresh deadline");
      expect(timeout.mock.calls[0][0]).toBeLessThan(
        vi.mocked(acquireOwnedLock).mock.calls[0][0].processingTtlSeconds *
          1000,
      );
      expect(prisma.mcpConnection.update).not.toHaveBeenCalled();
      expect(clearOwnedLock).toHaveBeenCalledTimes(1);
    } finally {
      fetchMock.mockRestore();
      timeout.mockRestore();
    }
  });

  it("only updates the same active grant after a refresh", async () => {
    vi.mocked(acquireOwnedLock).mockResolvedValue("owner");
    vi.mocked(clearOwnedLock).mockResolvedValue(true);
    await getAuthToken({
      integration: { ...MCP_INTEGRATIONS.atomicmail, isCustom: false },
      emailAccountId: "mailbox-1",
    });
    expect(prisma.mcpConnection.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "connection-1",
          isActive: true,
          updatedAt: new Date(500),
        }),
      }),
    );
  });

  it("does not refresh a new authorization using the previous external account's grant", async () => {
    vi.mocked(exchangeAuthorization).mockResolvedValue({
      access_token: "new-account-access",
      token_type: "Bearer",
      expires_in: 1,
    });
    await handleOAuthCallback({
      integration: notionIntegration,
      emailAccountId: "mailbox-1",
      code: "new-account-code",
      codeVerifier: "verifier",
      redirectUri: "https://example.com/oauth/callback",
    });

    await expect(
      getAuthToken({
        integration: notionIntegration,
        emailAccountId: "mailbox-1",
      }),
    ).rejects.toThrow("no refresh token is available");
    expect(refreshAuthorization).not.toHaveBeenCalled();
  });

  it("preserves an omitted refresh token when refreshing the same grant", async () => {
    await expect(
      getAuthToken({
        integration: notionIntegration,
        emailAccountId: "mailbox-1",
      }),
    ).resolves.toBe("refreshed-old-account-access");
    expect(prisma.mcpConnection.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ refreshToken: "old-account-refresh" }),
      }),
    );
  });
});
