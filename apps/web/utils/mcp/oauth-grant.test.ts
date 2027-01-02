import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  exchangeAuthorization,
  refreshAuthorization,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { InvalidClientError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { Prisma } from "@/generated/prisma/client";
import {
  acquireOwnedLock,
  clearOwnedLock,
  markOwnedLockProcessed,
} from "@/utils/redis/owned-lock";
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
  markOwnedLockProcessed: vi.fn(),
  clearOwnedLock: vi.fn(),
}));
vi.mock("@modelcontextprotocol/sdk/client/auth.js", () => ({
  exchangeAuthorization: vi.fn(),
  refreshAuthorization: vi.fn(),
}));

const notionIntegration = { ...MCP_INTEGRATIONS.notion, isCustom: false };

describe("OAuth grant replacement", () => {
  const atomic = {
    integration: { ...MCP_INTEGRATIONS.atomicmail, isCustom: false },
    emailAccountId: "mailbox-1",
  };
  let connection: Record<string, unknown>;
  let saveGate: Promise<void> | undefined;
  beforeEach(() => {
    vi.resetAllMocks();
    saveGate = undefined;
    vi.mocked(acquireOwnedLock).mockResolvedValue("owner");
    vi.mocked(clearOwnedLock).mockResolvedValue(true);
    vi.mocked(markOwnedLockProcessed).mockResolvedValue(true);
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
    connection = {
      id: "connection-1",
      emailAccountId: "mailbox-1",
      accessToken: "old-account-access",
      refreshToken: "old-account-refresh",
      updatedAt: new Date(500),
      expiresAt: new Date(0),
      isActive: true,
    };
    prisma.mcpConnection.findFirst.mockImplementation(
      () => Promise.resolve({ ...connection }) as never,
    );
    prisma.mcpConnection.upsert.mockImplementation(({ update }) => {
      for (const [key, value] of Object.entries(update)) {
        if (value !== undefined) connection[key] = value;
      }
      return Promise.resolve(connection) as never;
    });
    prisma.mcpConnection.update.mockImplementation(({ where, data }) => {
      const save = async () => {
        if (data.accessToken && saveGate) await saveGate;
        if (
          where.id !== connection.id ||
          where.emailAccountId !== connection.emailAccountId ||
          (where.updatedAt && where.updatedAt !== connection.updatedAt) ||
          (where.isActive !== undefined &&
            where.isActive !== connection.isActive)
        ) {
          return Promise.reject(
            new Prisma.PrismaClientKnownRequestError("Grant changed", {
              code: "P2025",
              clientVersion: "test",
            }),
          ) as never;
        }
        connection = {
          ...connection,
          ...data,
          updatedAt: new Date(Number(connection.updatedAt) + 1),
        };
        return connection;
      };
      return save() as never;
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

  it("retries a timed-out request once with a fresh deadline under the same lock", async () => {
    vi.mocked(acquireOwnedLock).mockResolvedValue("owner");
    vi.mocked(clearOwnedLock).mockResolvedValue(true);
    const request = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValueOnce(request.signal);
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
      await expect(getAuthToken(atomic)).resolves.toBe(
        "refreshed-old-account-access",
      );
      expect(request.signal.aborted).toBe(true);
      expect(timeout.mock.calls[0][0]).toBeLessThan(
        vi.mocked(acquireOwnedLock).mock.calls[0][0].processingTtlSeconds *
          1000,
      );
      expect(connection.refreshToken).toBe("old-account-refresh");
      expect(clearOwnedLock).toHaveBeenCalledTimes(1);
      expect(refreshAuthorization).toHaveBeenCalledTimes(2);
      expect(acquireOwnedLock).toHaveBeenCalledTimes(1);
    } finally {
      fetchMock.mockRestore();
      timeout.mockRestore();
    }
  });

  it.each([
    "success",
    "invalid client",
  ])("preserves a reconnect during an old refresh (%s)", async (outcome) => {
    vi.mocked(refreshAuthorization).mockImplementationOnce(async () => {
      connection = {
        ...connection,
        updatedAt: new Date(700),
        refreshToken: "new-grant",
        accessToken: "new-access",
      };
      if (outcome === "invalid client") throw new InvalidClientError("retired");
      return {
        access_token: "stale",
        refresh_token: "stale-grant",
        token_type: "Bearer",
      };
    });
    await expect(getAuthToken(atomic)).rejects.toThrow();
    expect(prisma.mcpConnection.update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "connection-1",
          emailAccountId: "mailbox-1",
        }),
      }),
    );
    expect(connection).toMatchObject({
      isActive: true,
      accessToken: "new-access",
      refreshToken: "new-grant",
    });
    expect(prisma.mcpIntegration.update).not.toHaveBeenCalled();
  });

  it("clears the rejected client when the current grant was deactivated", async () => {
    vi.mocked(refreshAuthorization).mockRejectedValueOnce(
      new InvalidClientError("retired"),
    );
    await expect(getAuthToken(atomic)).rejects.toThrow("reconnect");
    expect(connection.isActive).toBe(false);
    expect(prisma.mcpIntegration.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { name: "atomicmail", oauthClientId: "client-id" },
        data: expect.objectContaining({ oauthClientId: null }),
      }),
    );
  });

  it("clears a rejected client if the same grant was paused", async () => {
    vi.mocked(refreshAuthorization).mockImplementationOnce(async () => {
      connection = { ...connection, updatedAt: new Date(800), isActive: false };
      throw new InvalidClientError("retired");
    });
    await expect(getAuthToken(atomic)).rejects.toThrow("reconnect");
    expect(connection.isActive).toBe(false);
    expect(prisma.mcpIntegration.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { name: "atomicmail", oauthClientId: "client-id" },
        data: expect.objectContaining({ oauthClientId: null }),
      }),
    );
  });

  it("keeps a failed pause probe from masking the reconnect error", async () => {
    vi.mocked(refreshAuthorization).mockImplementationOnce(async () => {
      connection = { ...connection, updatedAt: new Date(800), isActive: false };
      prisma.mcpConnection.findFirst.mockRejectedValueOnce(
        new Error("database down"),
      );
      throw new InvalidClientError("retired");
    });
    await expect(getAuthToken(atomic)).rejects.toThrow("reconnect");
    expect(prisma.mcpIntegration.update).not.toHaveBeenCalled();
  });

  it("does not submit a refresh 45 seconds after the claim or deactivate it early", async () => {
    connection = {
      ...connection,
      accessToken: null,
      expiresAt: new Date(Date.now() - 45_000),
    };
    await expect(getAuthToken(atomic)).rejects.toThrow("in progress");
    expect(refreshAuthorization).not.toHaveBeenCalled();
    expect(prisma.mcpConnection.update).not.toHaveBeenCalled();
    expect(connection.isActive).toBe(true);
  });

  it.each([
    503, 429,
  ])("handles HTTP %i without replaying a rate-limited request", async (status) => {
    const transport = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("", { status }));
    vi.mocked(refreshAuthorization)
      .mockImplementationOnce(async (url, options) => {
        await options.fetchFn?.(url);
        throw new Error("upstream error");
      })
      .mockResolvedValueOnce({
        access_token: "new-access",
        refresh_token: "replacement",
        expires_in: 900,
        token_type: "Bearer",
      });
    try {
      if (status === 429) {
        await expect(getAuthToken(atomic)).rejects.toThrow("upstream error");
        expect(refreshAuthorization).toHaveBeenCalledTimes(1);
        expect(connection.accessToken).toBe("old-account-access");
      } else {
        await expect(getAuthToken(atomic)).resolves.toBe("new-access");
        expect(refreshAuthorization).toHaveBeenCalledTimes(2);
        expect(connection.refreshToken).toBe("replacement");
      }
    } finally {
      transport.mockRestore();
    }
  });

  it.each([
    true,
    false,
  ])("bounds transport retries when the grant changes: %s", async (changed) => {
    const transport = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => {
        if (changed)
          connection = {
            ...connection,
            updatedAt: new Date(900),
            accessToken: "other-access",
            refreshToken: "other-refresh",
          };
        throw new Error("offline");
      });
    vi.mocked(refreshAuthorization).mockImplementation(async (url, options) => {
      await options.fetchFn?.(url);
      throw new Error("missing transport");
    });
    try {
      await expect(getAuthToken(atomic)).rejects.toThrow(
        changed ? "changed" : "offline",
      );
      expect(transport).toHaveBeenCalledTimes(changed ? 1 : 2);
      if (changed) expect(connection.refreshToken).toBe("other-refresh");
      expect(acquireOwnedLock).toHaveBeenCalledTimes(1);
    } finally {
      transport.mockRestore();
    }
  });

  it("recovers a lost response after a restart without extending the retry window", async () => {
    connection = {
      ...connection,
      accessToken: null,
      expiresAt: new Date(Date.now() - 30_000),
    };
    vi.mocked(refreshAuthorization).mockResolvedValueOnce({
      access_token: "new-access",
      refresh_token: "replacement",
      expires_in: 900,
      token_type: "Bearer",
    });
    await expect(getAuthToken(atomic)).resolves.toBe("new-access");
    expect(connection.refreshToken).toBe("replacement");
    expect(refreshAuthorization).toHaveBeenCalledTimes(1);
  });

  it("does not start a third exchange when the recovery response is also lost", async () => {
    connection = {
      ...connection,
      accessToken: null,
      expiresAt: new Date(Date.now() - 30_000),
    };
    vi.mocked(refreshAuthorization).mockRejectedValueOnce(
      new Error("lost response"),
    );
    await expect(getAuthToken(atomic)).rejects.toThrow("lost response");
    await expect(getAuthToken(atomic)).rejects.toThrow("reconnect");
    expect(refreshAuthorization).toHaveBeenCalledTimes(1);
  });

  it("does not send a retired grant after the provider recovery window", async () => {
    connection = {
      ...connection,
      accessToken: null,
      expiresAt: new Date(Date.now() - 125_000),
      updatedAt: new Date(),
    };
    await expect(getAuthToken(atomic)).rejects.toThrow("reconnect");
    expect(connection.isActive).toBe(false);
    expect(refreshAuthorization).not.toHaveBeenCalled();
  });

  it("handles a pause between reading and claiming a grant", async () => {
    prisma.mcpConnection.update.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("row moved", {
        code: "P2025",
        clientVersion: "test",
      }),
    );
    await expect(getAuthToken(atomic)).rejects.toThrow("paused");
    expect(refreshAuthorization).not.toHaveBeenCalled();
  });

  it("does not retry if the recovery claim itself took too long", async () => {
    vi.useFakeTimers();
    try {
      connection = {
        ...connection,
        accessToken: null,
        expiresAt: new Date(Date.now() - 30_000),
      };
      prisma.mcpConnection.update.mockImplementationOnce(() => {
        vi.setSystemTime(Date.now() + 20_000);
        return Promise.resolve({ updatedAt: new Date() }) as never;
      });
      await expect(getAuthToken(atomic)).rejects.toThrow("reconnect");
      expect(refreshAuthorization).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops renewing a stalled write without replaying the old grant", async () => {
    vi.useFakeTimers();
    try {
      const write = Promise.withResolvers<void>();
      saveGate = write.promise;
      vi.mocked(refreshAuthorization).mockResolvedValueOnce({
        access_token: "new-access",
        refresh_token: "rotated",
        expires_in: 3600,
        token_type: "Bearer",
      });
      const result = getAuthToken(atomic).catch(
        (error: Error) => error.message,
      );
      await vi.advanceTimersByTimeAsync(65_000);
      const count = vi.mocked(markOwnedLockProcessed).mock.calls.length;
      await vi.advanceTimersByTimeAsync(35_000);
      expect(markOwnedLockProcessed).toHaveBeenCalledTimes(count);
      await expect(result).resolves.toMatch(/timed out/);
      await expect(getAuthToken(atomic)).rejects.toThrow("in progress");
      expect(refreshAuthorization).toHaveBeenCalledTimes(1);
      write.resolve();
      await vi.advanceTimersByTimeAsync(0);
      await expect(getAuthToken(atomic)).resolves.toBe("new-access");
      expect(connection).toMatchObject({
        isActive: true,
        refreshToken: "rotated",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("allows another attempt when Redis hangs releasing a failed refresh", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(clearOwnedLock).mockReturnValueOnce(new Promise(() => {}));
      vi.mocked(refreshAuthorization).mockRejectedValueOnce(
        new Error("network failure"),
      );
      const result = getAuthToken(atomic).catch(
        (error: Error) => error.message,
      );
      await vi.advanceTimersByTimeAsync(2000);
      const retry = getAuthToken(atomic);
      await vi.advanceTimersByTimeAsync(0);
      expect(refreshAuthorization).toHaveBeenCalledTimes(2);
      await expect(result).resolves.toBe("network failure");
      await expect(retry).resolves.toBe("refreshed-old-account-access");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the rotated credentials on pause without returning access or resuming", async () => {
    vi.mocked(refreshAuthorization).mockImplementationOnce(async () => {
      connection = { ...connection, updatedAt: new Date(800), isActive: false };
      return {
        access_token: "fresh",
        refresh_token: "rotated",
        token_type: "Bearer",
      };
    });
    await expect(getAuthToken(atomic)).rejects.toThrow("paused");
    expect(connection).toMatchObject({
      isActive: false,
      accessToken: "fresh",
      refreshToken: "rotated",
    });
  });

  it("releases a late Redis acquisition without starting a refresh", async () => {
    vi.useFakeTimers();
    try {
      const late = Promise.withResolvers<string>();
      vi.mocked(acquireOwnedLock).mockReturnValueOnce(late.promise);
      const result = expect(getAuthToken(atomic)).rejects.toThrow("retry");
      await vi.advanceTimersByTimeAsync(30_001);
      await result;
      late.resolve("late");
      await vi.advanceTimersByTimeAsync(0);
      expect(refreshAuthorization).not.toHaveBeenCalled();
      expect(clearOwnedLock).toHaveBeenCalledWith({
        key: "mcp:refresh:connection-1",
        lockToken: "late",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("renews ownership until the database saves the rotated grant", async () => {
    vi.useFakeTimers();
    try {
      const write = Promise.withResolvers<void>();
      saveGate = write.promise;
      const result = getAuthToken(atomic);
      await vi.advanceTimersByTimeAsync(35_000);
      const renewals = vi.mocked(markOwnedLockProcessed).mock.calls.length;
      write.resolve();
      await result;
      expect(renewals).toBeGreaterThanOrEqual(2);
      await vi.advanceTimersByTimeAsync(35_000);
      expect(markOwnedLockProcessed).toHaveBeenCalledTimes(renewals);
      expect(clearOwnedLock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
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
