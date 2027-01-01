import { describe, expect, it } from "vitest";
import { getUnsubscribeRecipient } from "./unsubscribe-recipient";

const accountEmail = "owner@example.com";

describe("getUnsubscribeRecipient", () => {
  it("uses the account address when the mail was sent to it", () => {
    expect(
      getUnsubscribeRecipient({
        headers: { to: "Owner <Owner@example.com>" },
        accountEmail,
      }),
    ).toBe(accountEmail);
  });

  it("uses the account address when it is on Bcc", () => {
    expect(
      getUnsubscribeRecipient({
        headers: { to: "someone@other.example", bcc: "owner@example.com" },
        accountEmail,
      }),
    ).toBe(accountEmail);
  });

  it("uses a plus address", () => {
    expect(
      getUnsubscribeRecipient({
        headers: { to: "owner+news@example.com" },
        accountEmail,
      }),
    ).toBe("owner+news@example.com");
  });

  it("does not pick between two plus addresses", () => {
    expect(
      getUnsubscribeRecipient({
        headers: { to: "owner+a@example.com, owner+b@example.com" },
        accountEmail,
      }),
    ).toBe(accountEmail);
  });

  it("declines an envelope alias not verified by the mailbox provider", () => {
    expect(
      getUnsubscribeRecipient({
        accountEmail,
        headers: {
          to: "shop@alias.example",
          "x-simplelogin-envelope-to": "shop@alias.example",
        },
        verifiedAliases: [],
      }),
    ).toBeUndefined();
  });

  it("uses the SimpleLogin alias the mail came in on", () => {
    expect(
      getUnsubscribeRecipient({
        verifiedAliases: ["shop.x7k2@alias.example"],
        headers: {
          to: "Shop <shop.x7k2@alias.example>",
          "x-simplelogin-envelope-to": "shop.x7k2@alias.example",
        },
        accountEmail,
      }),
    ).toBe("shop.x7k2@alias.example");
  });

  it("uses the SimpleLogin alias when the sender put a list address on To", () => {
    expect(
      getUnsubscribeRecipient({
        verifiedAliases: ["shop.x7k2@alias.example"],
        headers: {
          to: "list@sender.example",
          "x-simplelogin-envelope-to": "shop.x7k2@alias.example",
        },
        accountEmail,
      }),
    ).toBe("shop.x7k2@alias.example");
  });

  it("does not use another address on To", () => {
    expect(
      getUnsubscribeRecipient({
        headers: { to: "team@other.example" },
        accountEmail,
      }),
    ).toBe(accountEmail);
  });

  it("falls back to the account address with no usable recipient", () => {
    expect(
      getUnsubscribeRecipient({
        headers: { to: "undisclosed-recipients:;" },
        accountEmail,
      }),
    ).toBe(accountEmail);
  });
});
