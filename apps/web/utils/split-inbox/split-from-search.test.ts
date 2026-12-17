import { describe, expect, it } from "vitest";
import {
  canOfferSplitFromSearch,
  looksLikeMailDomain,
  searchQueryToSplitDraft,
} from "@/utils/split-inbox/split-from-search";

const labels = [
  { id: "Label_1", name: "Clients/Acme Projects" },
  { id: "Label_2", name: "Travel" },
];

function draft(query: string, supportsStarred = true) {
  return searchQueryToSplitDraft({ query, labels, supportsStarred });
}

describe("searchQueryToSplitDraft", () => {
  it("turns search operators into split conditions", () => {
    expect(
      draft(
        'from:billing@example.com to:@example.org cc:lead@example.org subject:"monthly invoice" is:unread is:starred',
      ),
    ).toEqual({
      name: "from:billing@example.com to:@example.org cc:lead@example.org",
      matchAll: true,
      filters: [
        { kind: "FROM", value: "billing@example.com" },
        { kind: "TO", value: "@example.org" },
        { kind: "CC", value: "lead@example.org" },
        { kind: "SUBJECT", value: "monthly invoice" },
        { kind: "UNREAD", value: null },
        { kind: "STARRED", value: null },
      ],
      skipped: [],
    });
  });

  it("reads a bare domain as the whole domain, as Gmail search does", () => {
    expect(draft("from:example.com").filters).toEqual([
      { kind: "FROM", value: "@example.com" },
    ]);
  });

  it("leaves out part of an address, which a split cannot hold", () => {
    // Gmail matches from:first.last against the address text; as a domain it
    // would make a split that is always empty.
    expect(draft("from:first.last")).toMatchObject({
      filters: [],
      skipped: ["from:first.last"],
    });
    expect(draft("to:example.co.uk").filters).toEqual([
      { kind: "TO", value: "@example.co.uk" },
    ]);
    expect(draft("cc:mail.example.io").filters).toEqual([
      { kind: "CC", value: "@mail.example.io" },
    ]);
  });

  it("resolves labels by name, with Gmail's hyphens for spaces and slashes", () => {
    expect(draft("label:clients-acme-projects").filters).toEqual([
      { kind: "LABEL", value: "Label_1" },
    ]);
    expect(draft("label:Travel").filters).toEqual([
      { kind: "LABEL", value: "Label_2" },
    ]);
    expect(draft("label:unknown").skipped).toEqual(["label:unknown"]);
  });

  it("maps the ages a split offers and skips the rest", () => {
    expect(draft("older_than:7d").filters).toEqual([
      { kind: "OLDER_THAN", value: "1w" },
    ]);
    expect(draft("older_than:1y").skipped).toEqual(["older_than:1y"]);
  });

  it("drops in:inbox, since a split is already the inbox", () => {
    expect(draft("in:inbox is:unread")).toMatchObject({
      filters: [{ kind: "UNREAD", value: null }],
      skipped: [],
    });
  });

  it("reports what a split cannot hold instead of widening it", () => {
    const result = draft(
      "from:a@example.com quarterly -from:b@example.com has:attachment after:2026/01/01",
    );
    expect(result.filters).toEqual([{ kind: "FROM", value: "a@example.com" }]);
    expect(result.skipped).toEqual([
      "quarterly",
      "-from:b@example.com",
      "has:attachment",
      "after:2026/01/01",
    ]);
  });

  it("keeps a second sender out, since match all would then match nothing", () => {
    const result = draft("from:a@example.com from:b@example.com");
    expect(result.filters).toHaveLength(1);
    expect(result.skipped).toEqual(["from:b@example.com"]);
  });

  it("leaves starred out where the account has no stars", () => {
    expect(draft("is:starred", false)).toMatchObject({
      filters: [],
      skipped: ["is:starred"],
    });
  });

  it("returns no conditions for plain words", () => {
    expect(draft("lunch plans").filters).toEqual([]);
  });

  it("caps the name at a split name's length", () => {
    expect(draft(`subject:${"a".repeat(80)}`).name).toHaveLength(60);
  });
});

describe("looksLikeMailDomain", () => {
  it.each([
    ["example.com", true],
    ["example.de", true],
    ["sub.example.org", true],
    ["example.app", true],
    ["first.last", false],
    ["example", false],
    ["example.c0m", false],
  ])("%s -> %s", (value, expected) => {
    expect(looksLikeMailDomain(value)).toBe(expected);
  });
});

describe("canOfferSplitFromSearch", () => {
  const ready = {
    listVisible: true,
    isAllAccounts: false,
    searchQuery: "from:billing@example.com",
    searchSettled: true,
    hasSettings: true,
  };

  it("offers the command for a settled search with the list on screen", () => {
    expect(canOfferSplitFromSearch(ready)).toBe(true);
  });

  it("hides it while an email is open full screen, where no builder can open", () => {
    expect(canOfferSplitFromSearch({ ...ready, listVisible: false })).toBe(
      false,
    );
  });

  it("hides it in All accounts, without a search, or before it settles", () => {
    expect(canOfferSplitFromSearch({ ...ready, isAllAccounts: true })).toBe(
      false,
    );
    expect(canOfferSplitFromSearch({ ...ready, searchQuery: "  " })).toBe(
      false,
    );
    expect(canOfferSplitFromSearch({ ...ready, searchSettled: false })).toBe(
      false,
    );
    expect(canOfferSplitFromSearch({ ...ready, hasSettings: false })).toBe(
      false,
    );
  });
});
