import { describe, expect, it } from "vitest";
import {
  findBlockForSender,
  getEmailDomain,
  isSharedMailDomain,
  parseBlockTarget,
  SHARED_MAIL_DOMAINS,
  toFilterFrom,
} from "@/utils/senders/block-target";

describe("isSharedMailDomain", () => {
  it.each([
    "gmail.com",
    "googlemail.com",
    "outlook.com",
    "outlook.de",
    "hotmail.com",
    "hotmail.co.uk",
    "live.com",
    "yahoo.com",
    "yahoo.co.jp",
    "icloud.com",
    "me.com",
    "gmx.de",
    "gmx.net",
    "web.de",
    "t-online.de",
    "proton.me",
    "protonmail.com",
    "GMAIL.COM",
    "@gmail.com",
  ])("treats %s as shared", (domain) => {
    expect(isSharedMailDomain(domain)).toBe(true);
  });

  it.each([
    "example.com",
    "mail.example.com",
    "gmail.example.com",
    "",
  ])("treats %s as not shared", (domain) => {
    expect(isSharedMailDomain(domain)).toBe(false);
  });

  it("keeps every entry lowercase with no leading @", () => {
    for (const entry of SHARED_MAIL_DOMAINS) {
      expect(entry).toBe(entry.toLowerCase());
      expect(entry.startsWith("@")).toBe(false);
    }
  });
});

describe("parseBlockTarget", () => {
  it("reads an address, also from a display-name header", () => {
    expect(parseBlockTarget("News <News@Example.com>")).toEqual({
      ok: true,
      target: { kind: "address", value: "news@example.com" },
    });
  });

  it("reads a domain from a domain, @domain or an address", () => {
    for (const input of ["example.com", "@Example.com", "a@example.com"]) {
      expect(parseBlockTarget(input, { kind: "domain" })).toEqual({
        ok: true,
        target: { kind: "domain", value: "example.com" },
      });
    }
    expect(parseBlockTarget("@example.com")).toMatchObject({
      target: { kind: "domain" },
    });
  });

  it("allows an address at a shared domain but refuses the domain", () => {
    expect(parseBlockTarget("someone@gmail.com")).toMatchObject({ ok: true });
    expect(
      parseBlockTarget("someone@gmail.com", { kind: "domain" }),
    ).toMatchObject({ ok: false, reason: "shared_domain" });
    expect(parseBlockTarget("hotmail.co.uk")).toMatchObject({
      ok: false,
      reason: "shared_domain",
    });
  });

  it("refuses the account's own address and domain", () => {
    const ownEmail = "me@company.example";
    expect(parseBlockTarget("me@company.example", { ownEmail })).toMatchObject({
      ok: false,
      reason: "own",
    });
    expect(
      parseBlockTarget("colleague@company.example", {
        kind: "domain",
        ownEmail,
      }),
    ).toMatchObject({ ok: false, reason: "own" });
    expect(
      parseBlockTarget("colleague@company.example", { ownEmail }),
    ).toMatchObject({ ok: true });
  });

  it("refuses a domain whose text block would catch a shared or own domain", () => {
    const outlook = { kind: "domain" as const, matchesLongerDomains: true };
    // "@gmail.co" as text also matches every @gmail.com sender.
    expect(parseBlockTarget("gmail.co", outlook)).toMatchObject({
      ok: false,
      reason: "shared_domain",
    });
    expect(parseBlockTarget("x@icloud.co", outlook)).toMatchObject({
      ok: false,
      reason: "shared_domain",
    });
    expect(
      parseBlockTarget("acme.co", {
        ...outlook,
        ownEmail: "me@acme.com",
      }),
    ).toMatchObject({ ok: false, reason: "own" });
    // Gmail filters match the domain exactly, so the same block is fine.
    expect(parseBlockTarget("gmail.co", { kind: "domain" })).toMatchObject({
      ok: true,
    });
    expect(parseBlockTarget("spam-sender.co", outlook)).toMatchObject({
      ok: true,
    });
  });

  it("rejects input that is neither an address nor a domain", () => {
    expect(
      parseBlockTarget("not an address", { kind: "address" }),
    ).toMatchObject({ ok: false, reason: "invalid_address" });
    expect(parseBlockTarget("localhost")).toMatchObject({
      ok: false,
      reason: "invalid_domain",
    });
  });
});

describe("toFilterFrom", () => {
  it("prefixes domains with @", () => {
    expect(toFilterFrom({ kind: "domain", value: "example.com" })).toBe(
      "@example.com",
    );
    expect(toFilterFrom({ kind: "address", value: "a@example.com" })).toBe(
      "a@example.com",
    );
  });
});

describe("findBlockForSender", () => {
  const blocks = [
    { kind: "domain" as const, value: "example.com", id: "d" },
    { kind: "address" as const, value: "a@example.com", id: "a" },
  ];

  it("prefers the address block, then the domain block", () => {
    expect(findBlockForSender(blocks, "A <A@example.com>")?.id).toBe("a");
    expect(findBlockForSender(blocks, "b@example.com")?.id).toBe("d");
    expect(findBlockForSender(blocks, "b@other.example")).toBeUndefined();
    expect(findBlockForSender(blocks, "")).toBeUndefined();
  });
});

describe("getEmailDomain", () => {
  it("returns the lowercase domain", () => {
    expect(getEmailDomain("Name <x@Sub.Example.com>")).toBe("sub.example.com");
    expect(getEmailDomain("nothing")).toBe("");
  });
});
