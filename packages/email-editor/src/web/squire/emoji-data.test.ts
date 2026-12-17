import { describe, expect, it } from "vitest";
import { findEmojiByName, getEmojiList, searchEmoji } from "./emoji-data";

describe("emoji data", () => {
  it("gives every emoji a unique shortcode", () => {
    const names = getEmojiList().map((entry) => entry.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.length).toBeGreaterThan(300);
  });

  it("finds an emoji by its shortcode or an alias", () => {
    expect(findEmojiByName("smile")?.char).toBe("😄");
    expect(findEmojiByName("THUMBSUP")?.char).toBe("👍");
    expect(findEmojiByName("like")?.char).toBe("👍");
    expect(findEmojiByName("no-such-emoji")).toBeNull();
  });

  it("ranks exact and prefix matches first", () => {
    expect(searchEmoji("heart")[0]?.name).toBe("heart");
    expect(searchEmoji("smi").map((entry) => entry.name)).toContain("smile");
    expect(searchEmoji("party")[0]?.char).toBe("🥳");
    expect(searchEmoji("zzzzqq")).toEqual([]);
    expect(searchEmoji("a", 3)).toHaveLength(3);
  });
});
