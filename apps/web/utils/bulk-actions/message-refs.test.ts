import { describe, expect, it } from "vitest";
import {
  gmailInboxRefsQuery,
  outlookInboxRefsRequest,
  outlookRefsPath,
  senderDomain,
} from "./message-refs";

const at = new Date("2026-12-01T10:00:00.000Z");

describe("gmailInboxRefsQuery", () => {
  it("limits to the inbox and writes times as whole seconds", () => {
    expect(gmailInboxRefsQuery({ before: at })).toBe(
      `in:inbox before:${at.getTime() / 1000}`,
    );
    expect(gmailInboxRefsQuery({ after: at, starred: true })).toBe(
      `in:inbox after:${at.getTime() / 1000} is:starred`,
    );
  });

  it("searches every folder for starred mail outside the inbox", () => {
    expect(gmailInboxRefsQuery({ starred: true, anyFolder: true })).toBe(
      "is:starred",
    );
    expect(outlookRefsPath({ starred: true, anyFolder: true })).toBe(
      "/me/messages",
    );
    expect(outlookRefsPath({ starred: true })).toBe(
      "/me/mailFolders/inbox/messages",
    );
  });

  it("matches a sender or everyone at a domain", () => {
    expect(gmailInboxRefsQuery({ from: "news@example.com" })).toBe(
      "in:inbox from:(news@example.com)",
    );
    expect(gmailInboxRefsQuery({ from: "@example.com" })).toBe(
      "in:inbox from:(example.com)",
    );
  });

  it("drops characters that would break out of the sender group", () => {
    expect(gmailInboxRefsQuery({ from: 'a") OR (b@example.com' })).toBe(
      "in:inbox from:(a OR b@example.com)",
    );
  });
});

describe("outlookInboxRefsRequest", () => {
  it("filters on received time, flag and sender address", () => {
    expect(
      outlookInboxRefsRequest({
        before: at,
        starred: true,
        from: "News@Example.com",
      }),
    ).toEqual({
      filter: `receivedDateTime lt ${at.toISOString()} and flag/flagStatus eq 'flagged' and from/emailAddress/address eq 'news@example.com'`,
    });
    expect(outlookInboxRefsRequest({ after: at })).toEqual({
      filter: `receivedDateTime ge ${at.toISOString()}`,
    });
  });

  it("searches for a domain, which has no exact filter", () => {
    expect(outlookInboxRefsRequest({ from: "@example.com" })).toEqual({
      search: '"from:example.com"',
    });
  });

  it("refuses a domain combined with other conditions", () => {
    expect(() =>
      outlookInboxRefsRequest({ from: "@example.com", before: at }),
    ).toThrow(/domain/);
  });

  it("escapes quotes in an address", () => {
    expect(outlookInboxRefsRequest({ from: "o'neil@example.com" })).toEqual({
      filter: "from/emailAddress/address eq 'o''neil@example.com'",
    });
  });
});

describe("senderDomain", () => {
  it("reads @domain and bare domains, not addresses", () => {
    expect(senderDomain("@Example.com")).toBe("example.com");
    expect(senderDomain("example.com")).toBe("example.com");
    expect(senderDomain("a@example.com")).toBeNull();
    expect(senderDomain("@")).toBeNull();
  });
});
