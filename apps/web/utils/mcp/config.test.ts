import { expect, it, vi } from "vitest";
import {
  getMcpProtectedResourceMetadata,
  getMcpScopes,
  getMcpResourceUrl,
  isMcpServerAvailable,
} from "@/utils/mcp/config";

const { config } = vi.hoisted(() => ({
  config: {
    NEXT_PUBLIC_BASE_URL: "https://example.com",
    MCP_SERVER_ENABLED: true,
    NEXT_PUBLIC_EXTERNAL_API_ENABLED: true,
    NEXT_PUBLIC_EMAIL_SEND_ENABLED: true,
    NEXT_PUBLIC_MAIL_APP_ENABLED: true,
    MCP_MAILBOX_TOOLS_ENABLED: true,
  },
}));
vi.mock("@/env", () => ({ env: config }));

it.each([
  ["https://example.com", true],
  ["http://example.com", false],
  ["http://localhost:3000", true],
  ["http://127.0.0.1:3000", true],
  ["http://[::1]:3000", true],
  ["http://localhost.example.com", false],
])("gates MCP bearer-token access at %s", (url, available) => {
  config.NEXT_PUBLIC_BASE_URL = url;
  expect(isMcpServerAvailable()).toBe(available);
});

it("uses /mcp as the canonical resource identifier", () => {
  config.NEXT_PUBLIC_BASE_URL = "https://example.com";
  expect(getMcpResourceUrl()).toBe("https://example.com/mcp");
  expect(getMcpProtectedResourceMetadata()).toMatchObject({
    resource: "https://example.com/mcp",
    authorization_servers: ["https://example.com/api/auth"],
    scopes_supported: ["mcp:read", "mcp:write", "mcp:send", "offline_access"],
  });
});

it("serves MCP without the external API", () => {
  config.NEXT_PUBLIC_BASE_URL = "https://example.com";
  config.NEXT_PUBLIC_EXTERNAL_API_ENABLED = false;
  expect(isMcpServerAvailable()).toBe(true);
  config.NEXT_PUBLIC_EXTERNAL_API_ENABLED = true;
});

it.each([
  "NEXT_PUBLIC_EMAIL_SEND_ENABLED",
  "NEXT_PUBLIC_MAIL_APP_ENABLED",
  "MCP_MAILBOX_TOOLS_ENABLED",
] as const)("does not offer mcp:send when %s is off", (flag) => {
  config.NEXT_PUBLIC_BASE_URL = "https://example.com";
  config[flag] = false;
  expect(getMcpScopes()).toEqual(["mcp:read", "mcp:write", "offline_access"]);
  expect(getMcpProtectedResourceMetadata().scopes_supported).not.toContain(
    "mcp:send",
  );
  config[flag] = true;
});
