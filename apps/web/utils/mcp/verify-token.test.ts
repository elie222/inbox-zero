import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { verifyMcpToken } from "@/utils/mcp/verify-token";
import prisma from "@/utils/__mocks__/prisma";

vi.mock("@/utils/prisma");
const { env } = vi.hoisted(() => ({
  env: {
    NEXT_PUBLIC_BASE_URL: "https://inbox.example.com",
    NEXT_PUBLIC_EMAIL_SEND_ENABLED: true,
    NEXT_PUBLIC_MAIL_APP_ENABLED: true,
    MCP_MAILBOX_TOOLS_ENABLED: true,
  },
}));
vi.mock("@/env", () => ({ env }));
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let jwks: { keys: Awaited<ReturnType<typeof exportJWK>>[] };

beforeAll(async () => {
  keys = await generateKeyPair("ES256");
  jwks = {
    keys: [
      { ...(await exportJWK(keys.publicKey)), kid: "test-key", alg: "ES256" },
    ],
  };
});
beforeEach(() => {
  vi.clearAllMocks();
  env.NEXT_PUBLIC_EMAIL_SEND_ENABLED = true;
  prisma.oauthConsent.findFirst.mockResolvedValue({
    scopes: ["mcp:read"],
  } as never);
});

it.each([
  ["expired", { exp: 1 }],
  ["wrong audience", { aud: "https://other.example.com" }],
  ["wrong issuer", { iss: "https://other.example.com" }],
  ["missing subject", { sub: undefined }],
])("rejects a token with %s before reading grants", async (_name, overrides) => {
  await expect(verifyMcpToken(await sign(overrides), jwks)).rejects.toThrow();
  expect(prisma.oauthConsent.findFirst).not.toHaveBeenCalled();
});

it("limits a token to the permissions still granted to its client", async () => {
  expect(
    await verifyMcpToken(await sign({ scope: "mcp:read mcp:write" }), jwks),
  ).toEqual({ userId: "owner", clientId: "client", scopes: ["mcp:read"] });
});

it("drops a send grant while the deployment cannot send", async () => {
  prisma.oauthConsent.findFirst.mockResolvedValue({
    scopes: ["mcp:read", "mcp:send"],
  } as never);
  const token = await sign({ scope: "mcp:read mcp:send" });
  expect((await verifyMcpToken(token, jwks))?.scopes).toEqual([
    "mcp:read",
    "mcp:send",
  ]);
  env.NEXT_PUBLIC_EMAIL_SEND_ENABLED = false;
  expect((await verifyMcpToken(token, jwks))?.scopes).toEqual(["mcp:read"]);
});

it("accepts a token after the login session is gone", async () => {
  expect(await verifyMcpToken(await sign(), jwks)).toEqual({
    userId: "owner",
    clientId: "client",
    scopes: ["mcp:read"],
  });
  expect(prisma.session.findFirst).not.toHaveBeenCalled();
});

it("rejects revoked or disabled grants", async () => {
  prisma.oauthConsent.findFirst.mockResolvedValue(null);
  expect(await verifyMcpToken(await sign(), jwks)).toBeNull();
  expect(prisma.oauthConsent.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {
        userId: "owner",
        clientId: "client",
        client: { disabled: false },
        user: { mcpServerEnabled: true, mcpTokenVersion: 3 },
      },
    }),
  );
});

it("rejects a malformed token version before querying Prisma", async () => {
  expect(
    await verifyMcpToken(await sign({ mcp_token_version: {} }), jwks),
  ).toBeNull();
  expect(prisma.oauthConsent.findFirst).not.toHaveBeenCalled();
});

async function sign(overrides: JWTPayload = {}) {
  return new SignJWT({
    sub: "owner",
    azp: "client",
    sid: "session",
    scope: "mcp:read",
    mcp_token_version: 3,
    aud: "https://inbox.example.com/mcp",
    iss: "https://inbox.example.com/api/auth",
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...overrides,
  })
    .setProtectedHeader({ alg: "ES256", kid: "test-key" })
    .sign(keys.privateKey);
}

it("rejects tokens that include additional audiences", async () => {
  const token = await sign({
    aud: ["https://inbox.example.com/mcp", "https://other.example.com"],
  });
  expect(await verifyMcpToken(token, jwks)).toBeNull();
  expect(prisma.oauthConsent.findFirst).not.toHaveBeenCalled();
});
