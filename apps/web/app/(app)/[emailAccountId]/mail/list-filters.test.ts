import { describe, expect, it } from "vitest";
import { GmailLabel } from "@/utils/gmail/label";
import { parseListFilter, withListFilter } from "./list-filters";

describe("parseListFilter", () => {
  it.each([
    "unread",
    "starred",
    "important",
    "noReply",
  ] as const)("reads %s from the address", (filter) => {
    expect(parseListFilter(filter)).toBe(filter);
  });

  it("ignores anything else", () => {
    expect(parseListFilter("bogus")).toBeNull();
    expect(parseListFilter(null)).toBeNull();
  });
});

describe("withListFilter", () => {
  it("keeps the query as it is without a filter", () => {
    const query = { type: "sent" };
    expect(withListFilter(query, null)).toBe(query);
  });

  it("scopes No Reply to the inbox and leaves the rest to the local store", () => {
    expect(withListFilter({}, "noReply")).toEqual({ type: "inbox" });
    expect(withListFilter({ type: "sent" }, "noReply")).toEqual({
      type: "sent",
    });
    expect(withListFilter({ labelId: "Label_1" }, "noReply")).toEqual({
      labelId: "Label_1",
    });
  });

  it("keeps the other filters' query conditions", () => {
    expect(withListFilter({}, "unread")).toEqual({
      type: "inbox",
      isUnread: true,
    });
    expect(withListFilter({ type: "inbox" }, "starred")).toEqual({
      type: "inbox",
      labelIds: [GmailLabel.STARRED],
    });
    expect(withListFilter({ type: "inbox" }, "important")).toEqual({
      type: "inbox",
      labelIds: [GmailLabel.IMPORTANT],
    });
  });
});
