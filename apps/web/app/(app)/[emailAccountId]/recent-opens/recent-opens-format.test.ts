import { describe, expect, it } from "vitest";
import {
  recentOpenThreadPath,
  summarizeRecipients,
} from "./recent-opens-format";

describe("summarizeRecipients", () => {
  it("names the first two recipients and counts the rest", () => {
    expect(
      summarizeRecipients(
        'Ada Lovelace <ada@example.com>, "Bo, Jr." <bo@example.com>, cy@example.com, di@example.com',
      ),
    ).toEqual({ names: ["Ada Lovelace", "Bo, Jr."], more: 2 });
  });

  it("falls back to the address when there is no name", () => {
    expect(summarizeRecipients("cy@example.com")).toEqual({
      names: ["cy@example.com"],
      more: 0,
    });
  });

  it("lists a recipient once", () => {
    expect(
      summarizeRecipients("Ada <ada@example.com>, Ada <ada@example.com>"),
    ).toEqual({ names: ["Ada"], more: 0 });
  });

  it("handles a message with no stored recipients", () => {
    expect(summarizeRecipients(null)).toEqual({ names: [], more: 0 });
  });
});

describe("recentOpenThreadPath", () => {
  it("opens the conversation from Sent", () => {
    expect(recentOpenThreadPath("thread/1")).toBe(
      "/mail?type=sent&thread-id=thread%2F1",
    );
  });
});
