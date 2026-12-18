import { describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import {
  hasExternalRecipient,
  isWeekendForUser,
  returnsToInbox,
  returnThreadToInbox,
} from "./auto-reminders";

describe("hasExternalRecipient", () => {
  it("treats another domain as external", () => {
    expect(
      hasExternalRecipient(
        { to: "Client <client@other.example>" },
        "me@company.example",
      ),
    ).toBe(true);
  });

  it("treats colleagues on the same domain as internal, in any header", () => {
    expect(
      hasExternalRecipient(
        {
          to: "a@company.example",
          cc: "B <b@Company.example>",
          bcc: "me@company.example",
        },
        "Me <me@company.example>",
      ),
    ).toBe(false);
  });

  it("finds an external address in Cc or Bcc", () => {
    expect(
      hasExternalRecipient(
        { to: "a@company.example", bcc: "x@elsewhere.example" },
        "me@company.example",
      ),
    ).toBe(true);
  });

  it("counts every other address as external on a public mail domain", () => {
    expect(
      hasExternalRecipient({ to: "friend@gmail.com" }, "me@gmail.com"),
    ).toBe(true);
    expect(hasExternalRecipient({ to: "me@gmail.com" }, "me@gmail.com")).toBe(
      false,
    );
  });

  it("is false with no recipients", () => {
    expect(hasExternalRecipient({}, "me@company.example")).toBe(false);
  });
});

describe("isWeekendForUser", () => {
  it("reads the weekday in the user's time zone", () => {
    // Friday 23:30 UTC is already Saturday in Berlin.
    const fridayNightUtc = new Date("2026-12-18T23:30:00Z");
    expect(isWeekendForUser(fridayNightUtc, "UTC")).toBe(false);
    expect(isWeekendForUser(fridayNightUtc, "Europe/Berlin")).toBe(true);
  });

  it("falls back to UTC for an unknown time zone", () => {
    expect(
      isWeekendForUser(new Date("2026-12-16T12:00:00Z"), "Not/AZone"),
    ).toBe(false);
  });
});

describe("returnsToInbox", () => {
  it.each([
    ["OFF", false],
    ["AI", true],
    ["EXTERNAL", true],
    [undefined, false],
  ] as const)("%s -> %s", (mode, expected) => {
    expect(returnsToInbox(mode)).toBe(expected);
  });
});

describe("returnThreadToInbox", () => {
  it("asks the provider to surface the conversation and reports it", async () => {
    const provider = {
      returnSentConversationToInbox: vi
        .fn()
        .mockResolvedValue({ surfaced: true, method: "copied" }),
    };
    await expect(
      returnThreadToInbox({
        provider,
        threadId: "t1",
        logger: createTestLogger(),
      }),
    ).resolves.toEqual({ surfaced: true, method: "copied" });
    expect(provider.returnSentConversationToInbox).toHaveBeenCalledWith("t1");
  });

  it("passes on that nothing reached the inbox", async () => {
    const provider = {
      returnSentConversationToInbox: vi
        .fn()
        .mockResolvedValue({ surfaced: false, method: "none" }),
    };
    await expect(
      returnThreadToInbox({
        provider,
        threadId: "t1",
        logger: createTestLogger(),
      }),
    ).resolves.toMatchObject({ surfaced: false });
  });
});
