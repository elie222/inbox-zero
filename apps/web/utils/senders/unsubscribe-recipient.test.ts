import { describe, expect, it } from "vitest";
import { getUnsubscribeRecipient } from "./unsubscribe-recipient";

const accountEmail = "owner@example.com";
const senderEmail = "news@sender.example";

describe("getUnsubscribeRecipient", () => {
  it("uses the account address when the mail was sent to it", () => {
    expect(
      getUnsubscribeRecipient({
        headers: { to: "Owner <Owner@example.com>" },
        senderEmail,
        accountEmail,
      }),
    ).toBe(accountEmail);
  });

  it("uses the alias the mail was delivered to", () => {
    expect(
      getUnsubscribeRecipient({
        headers: { to: "shop.x7k2@alias.example" },
        senderEmail,
        accountEmail,
      }),
    ).toBe("shop.x7k2@alias.example");
  });

  it("uses a plus address", () => {
    expect(
      getUnsubscribeRecipient({
        headers: { to: "owner+news@example.com" },
        senderEmail,
        accountEmail,
      }),
    ).toBe("owner+news@example.com");
  });

  it("uses a plus address on the sender's own domain", () => {
    expect(
      getUnsubscribeRecipient({
        headers: { to: "owner+news@example.com" },
        senderEmail: "news@example.com",
        accountEmail,
      }),
    ).toBe("owner+news@example.com");
  });

  it("uses the account address when it is on Bcc", () => {
    expect(
      getUnsubscribeRecipient({
        headers: { to: "someone@other.example", bcc: "owner@example.com" },
        senderEmail,
        accountEmail,
      }),
    ).toBe(accountEmail);
  });

  it("ignores the sender's own addresses, as in a Bcc'd newsletter", () => {
    expect(
      getUnsubscribeRecipient({
        headers: {
          to: "Sender list <list@sender.example>",
          cc: "shop.x7k2@alias.example",
        },
        senderEmail,
        accountEmail,
      }),
    ).toBe("shop.x7k2@alias.example");
  });

  it("ignores a list address on the sender's parent domain", () => {
    expect(
      getUnsubscribeRecipient({
        headers: { to: "list@sender.example" },
        senderEmail: "news@mail.sender.example",
        accountEmail,
      }),
    ).toBe(accountEmail);
  });

  it("keeps another address on a shared public mail domain", () => {
    expect(
      getUnsubscribeRecipient({
        headers: { to: "someone.alias@gmail.com" },
        senderEmail: "newsletter@gmail.com",
        accountEmail,
      }),
    ).toBe("someone.alias@gmail.com");
  });

  it("falls back to the account address when the recipient is ambiguous", () => {
    expect(
      getUnsubscribeRecipient({
        headers: { to: "a@alias.example, b@other.example" },
        senderEmail,
        accountEmail,
      }),
    ).toBe(accountEmail);
  });

  it("falls back to the account address with no usable recipient", () => {
    expect(
      getUnsubscribeRecipient({
        headers: { to: "undisclosed-recipients:;" },
        senderEmail,
        accountEmail,
      }),
    ).toBe(accountEmail);
  });
});
