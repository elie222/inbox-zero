import { describe, expect, it } from "vitest";
import { createSnippetBody, updateSnippetBody } from "./snippet.validation";

describe("snippet validation", () => {
  it("accepts recipient lists and a subject", () => {
    expect(
      createSnippetBody.parse({
        shortcut: "/Intro",
        content: "Hello",
        subject: "  Hi  ",
        to: "Alex <alex@example.com>, sam@example.com",
        cc: "",
      }),
    ).toEqual({
      shortcut: "intro",
      content: "Hello",
      subject: "Hi",
      to: "Alex <alex@example.com>, sam@example.com",
      cc: "",
    });
  });

  it("rejects text that is not an address list", () => {
    expect(
      updateSnippetBody.safeParse({
        id: "s1",
        shortcut: "intro",
        content: "Hello",
        bcc: "not an address",
      }).success,
    ).toBe(false);
  });
});
