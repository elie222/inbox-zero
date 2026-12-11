import { describe, expect, it, vi } from "vitest";
import { isMcpOAuthNextPath } from "@/utils/app-review-demo";

vi.mock("@/env", () => ({
  env: {
    APP_REVIEW_DEMO_ENABLED: true,
    APP_REVIEW_DEMO_ACCOUNTS: "[]",
  },
}));

describe("isMcpOAuthNextPath", () => {
  it("matches MCP OAuth authorize and consent paths with or without query strings", () => {
    expect(isMcpOAuthNextPath("/api/auth/oauth2/authorize")).toBe(true);
    expect(
      isMcpOAuthNextPath(
        "/api/auth/oauth2/authorize?client_id=test&scope=mcp%3Aread",
      ),
    ).toBe(true);
    expect(isMcpOAuthNextPath("/mcp/consent?client_id=test&sig=abc")).toBe(
      true,
    );
  });

  it("rejects non-OAuth paths", () => {
    expect(isMcpOAuthNextPath(null)).toBe(false);
    expect(isMcpOAuthNextPath(undefined)).toBe(false);
    expect(isMcpOAuthNextPath("/")).toBe(false);
    expect(isMcpOAuthNextPath("/welcome")).toBe(false);
    expect(isMcpOAuthNextPath("/api/auth/oauth2/authorize/extra")).toBe(false);
    expect(isMcpOAuthNextPath("/settings")).toBe(false);
  });
});
