import { describe, expect, it } from "vitest";
import {
  GraphPagination,
  isAllowedMicrosoftGraphPageToken,
  resolveMicrosoftGraphNextLink,
} from "@/utils/outlook/page-token";

describe("isAllowedMicrosoftGraphPageToken", () => {
  it("allows opaque continuation tokens", () => {
    expect(isAllowedMicrosoftGraphPageToken("page-token-1")).toBe(true);
  });

  it("allows Microsoft Graph next links", () => {
    expect(
      isAllowedMicrosoftGraphPageToken(
        "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=abc",
      ),
    ).toBe(true);
  });

  it("allows Microsoft Graph national cloud next links", () => {
    expect(
      isAllowedMicrosoftGraphPageToken(
        "https://microsoftgraph.chinacloudapi.cn/v1.0/me/messages?$skiptoken=abc",
      ),
    ).toBe(true);
  });

  it("allows Microsoft Graph canary next links", () => {
    expect(
      isAllowedMicrosoftGraphPageToken(
        "https://canary.graph.microsoft.com/v1.0/me/messages?$skiptoken=abc",
      ),
    ).toBe(true);
  });

  it("rejects non-Graph hosts", () => {
    expect(
      isAllowedMicrosoftGraphPageToken(
        "https://graph.microsoft.com.example.com/v1.0/me/messages",
      ),
    ).toBe(false);
  });

  it("rejects non-https Graph URLs", () => {
    expect(
      isAllowedMicrosoftGraphPageToken(
        "http://graph.microsoft.com/v1.0/me/messages?$skiptoken=abc",
      ),
    ).toBe(false);
  });

  it("rejects protocol-relative URLs", () => {
    expect(isAllowedMicrosoftGraphPageToken("//169.254.169.254/latest")).toBe(
      false,
    );
  });

  it("rejects tokens with embedded URLs", () => {
    expect(
      isAllowedMicrosoftGraphPageToken(
        "token-prefix-https://169.254.169.254/latest",
      ),
    ).toBe(false);
  });
});

describe("resolveMicrosoftGraphNextLink", () => {
  it("returns the URL for allowed Microsoft Graph next links", () => {
    const pageToken =
      "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=abc";

    expect(resolveMicrosoftGraphNextLink(pageToken)).toBe(pageToken);
  });

  it("resolves relative Graph continuation links instead of restarting page one", () => {
    const pageToken = "/v1.0/me/mailFolders/inbox/messages?%24skip=20";
    expect(resolveMicrosoftGraphNextLink(pageToken)).toBe(
      `https://graph.microsoft.com${pageToken}`,
    );
  });

  it("rejects relative-looking links that contain an embedded external URL", () => {
    expect(() =>
      resolveMicrosoftGraphNextLink("/v1.0/https://169.254.169.254/latest"),
    ).toThrow("Invalid Outlook page token");
  });

  it("returns null for opaque tokens", () => {
    expect(resolveMicrosoftGraphNextLink("page-token-1")).toBeNull();
  });

  it("returns null for nullish tokens", () => {
    expect(resolveMicrosoftGraphNextLink(null)).toBeNull();
    expect(resolveMicrosoftGraphNextLink(undefined)).toBeNull();
  });

  it("throws for absolute URLs outside Microsoft Graph", () => {
    expect(() =>
      resolveMicrosoftGraphNextLink("http://169.254.169.254/latest/meta-data"),
    ).toThrow("Invalid Outlook page token");
  });
});

describe("GraphPagination", () => {
  it("follows changing tokens at the same offset and rejects a replay", () => {
    const pages = new GraphPagination(
      "/v1.0/me/messages?$skip=20&$skiptoken=a",
    );
    const next = "/v1.0/me/messages?$skip=20&$skiptoken=b";
    expect(pages.next(next)).toBe(next);
    expect(
      pages.next("/v1.0/me/messages?$skip=10&$skiptoken=d"),
    ).toBeUndefined();
    expect(pages.next("/v1.0/me/messages?$skip=10")).toBeUndefined();
    expect(
      pages.requireNext("/v1.0/me/messages?$skip=20&$skiptoken=c"),
    ).toContain("$skiptoken=c");
    expect(
      pages.next("/v1.0/me/messages?$skip=40&$skiptoken=a"),
    ).toBeUndefined();
  });

  it("keeps the offset watermark across opaque pages", () => {
    const pages = new GraphPagination("/v1.0/me/messages?$skip=40");
    expect(pages.next("opaque")).toBe("opaque");
    expect(pages.next("/v1.0/me/messages?$skip=20")).toBeUndefined();
    expect(pages.next("/v1.0/me/messages?$skip=60")).toBeDefined();
  });

  it("stops partial results but fails a complete read on an invalid link", () => {
    const pages = new GraphPagination();
    const invalid = "https://invalid.example.com/v1.0/me/messages?$skip=20";
    expect(pages.next(invalid)).toBeUndefined();
    expect(() => pages.requireNext(invalid)).toThrow();
  });

  it("preserves opaque cursors and stops on a cycle", () => {
    const pages = new GraphPagination("first");
    expect(pages.next("second")).toBe("second");
    expect(pages.next("first")).toBeUndefined();
  });

  it("recognizes equivalent Graph links and preserves changing skip tokens", () => {
    const pages = new GraphPagination(
      "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=abc",
    );
    const next = "/v1.0/me/messages?$skiptoken=def";
    expect(pages.next(next)).toBe(next);
    expect(pages.next("/v1.0/me/messages?%24skiptoken=abc")).toBeUndefined();
  });
});
