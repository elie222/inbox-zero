// @vitest-environment jsdom
import { unstable_serialize } from "swr";
import { beforeEach, describe, expect, it } from "vitest";
import type { MailSettingsResponse } from "@/app/api/mail/settings/route";
import {
  accountIdFromSnapshotKey,
  clearPersistedSwrCache,
  clearPersistedSwrCacheForAccount,
  persistSwrEntries,
  readPersistedSwrEntries,
  resetSwrPersistenceBlocksForTesting,
} from "./swr-persistence";

const ACCOUNT_A = "account-a";
const ACCOUNT_B = "account-b";

function cacheWith(entries: Record<string, unknown>) {
  return new Map(Object.entries(entries).map(([key, data]) => [key, { data }]));
}

describe("swr-persistence", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetSwrPersistenceBlocksForTesting();
  });

  it("round-trips whitelisted entries per account", () => {
    persistSwrEntries(
      ACCOUNT_A,
      cacheWith({
        "/api/labels": { labels: [{ id: "l1", name: "Newsletters" }] },
        "/api/mail/settings": { splits: [] },
      }),
    );

    const restored = readPersistedSwrEntries(ACCOUNT_A);
    expect(restored.get("/api/labels")).toEqual({
      data: { labels: [{ id: "l1", name: "Newsletters" }] },
      isLoading: false,
      isValidating: false,
    });
    expect(restored.get("/api/mail/settings")?.data).toEqual({ splits: [] });
  });

  it("keeps the signature and send-as entries under the account's own key", () => {
    persistSwrEntries(
      ACCOUNT_A,
      cacheWith({
        [unstable_serialize(["/api/user/signature", ACCOUNT_A])]: {
          signatureHtml: "A",
        },
        [unstable_serialize(["/api/user/send-as", ACCOUNT_A])]: {
          addresses: [{ email: "a@example.com" }],
        },
        // Fetched for whichever account the route belongs to, so never kept.
        "/api/user/signature": { signatureHtml: "route account" },
        [unstable_serialize(["/api/user/send-as", ACCOUNT_B])]: {
          addresses: [{ email: "b@example.com" }],
        },
      }),
    );

    const restored = readPersistedSwrEntries(ACCOUNT_A);
    expect(restored.get("/api/user/signature")?.data).toEqual({
      signatureHtml: "A",
    });
    expect(restored.get("/api/user/send-as")?.data).toEqual({
      addresses: [{ email: "a@example.com" }],
    });
  });

  it("does not leak entries across accounts", () => {
    persistSwrEntries(ACCOUNT_A, cacheWith({ "/api/labels": { labels: [] } }));

    expect(readPersistedSwrEntries(ACCOUNT_B).size).toBe(0);
  });

  it("ignores snapshots from the previous cache version", () => {
    window.localStorage.setItem(
      `inbox-zero:swr:v1:${ACCOUNT_A}`,
      JSON.stringify({
        "/api/mail/settings": {
          splits: [{ id: "split-1", kind: "LABEL", value: "label-1" }],
        },
        "/api/labels": { labels: [] },
      }),
    );

    expect(readPersistedSwrEntries(ACCOUNT_A).size).toBe(0);
  });

  it("preserves valid cached mail settings including split filters", () => {
    const settings: MailSettingsResponse = {
      layout: "SPLIT",
      expandedPreview: true,
      bundleInbox: false,
      groupBySender: true,
      autoSummarize: true,
      instantReply: true,
      defaultSplitId: null,
      setup: "DONE",
      remoteImages: "ALWAYS",
      splits: [
        {
          id: "split-1",
          name: "Saved",
          order: 0,
          matchAll: false,
          bundleInInbox: false,
          hideFromAll: false,
          hideWhenEmpty: false,
          notify: false,
          filters: [
            { kind: "LABEL", value: "label-1" },
            { kind: "LABEL", value: "label-2" },
          ],
        },
        {
          id: "split-2",
          name: "Inbox",
          order: 1,
          matchAll: true,
          bundleInInbox: false,
          hideFromAll: false,
          hideWhenEmpty: false,
          notify: false,
          filters: [],
        },
      ],
    };
    persistSwrEntries(ACCOUNT_A, cacheWith({ "/api/mail/settings": settings }));
    expect(
      readPersistedSwrEntries(ACCOUNT_A).get("/api/mail/settings")?.data,
    ).toEqual(settings);
  });

  it("ignores non-whitelisted cache keys", () => {
    persistSwrEntries(
      ACCOUNT_A,
      cacheWith({
        "/api/labels": { labels: [] },
        "/api/threads?limit=20": { threads: ["should not persist"] },
      }),
    );

    const stored = window.localStorage.getItem(
      `inbox-zero:swr:v2:${ACCOUNT_A}`,
    );
    expect(stored).not.toContain("should not persist");
    expect(
      readPersistedSwrEntries(ACCOUNT_A).has("/api/threads?limit=20"),
    ).toBe(false);
  });

  it("keeps previously persisted keys when the cache only has a subset", () => {
    persistSwrEntries(
      ACCOUNT_A,
      cacheWith({
        "/api/labels": { labels: ["old"] },
        "/api/mail/settings": { splits: [7] },
      }),
    );

    // A page that only fetched labels persists; settings must survive.
    persistSwrEntries(
      ACCOUNT_A,
      cacheWith({ "/api/labels": { labels: ["new"] } }),
    );

    const restored = readPersistedSwrEntries(ACCOUNT_A);
    expect(restored.get("/api/labels")?.data).toEqual({ labels: ["new"] });
    expect(restored.get("/api/mail/settings")?.data).toEqual({ splits: [7] });
  });

  it("returns nothing for a corrupt snapshot instead of throwing", () => {
    window.localStorage.setItem(`inbox-zero:swr:v2:${ACCOUNT_A}`, "{not json");

    expect(readPersistedSwrEntries(ACCOUNT_A).size).toBe(0);
  });

  it("skips persisting when there is no whitelisted data", () => {
    persistSwrEntries(ACCOUNT_A, cacheWith({ "/api/other": { x: 1 } }));

    expect(window.localStorage.length).toBe(0);
  });

  it("clears one account without touching others", () => {
    persistSwrEntries(ACCOUNT_A, cacheWith({ "/api/labels": { labels: [] } }));
    persistSwrEntries(ACCOUNT_B, cacheWith({ "/api/labels": { labels: [] } }));

    clearPersistedSwrCacheForAccount(ACCOUNT_A);

    expect(readPersistedSwrEntries(ACCOUNT_A).size).toBe(0);
    expect(readPersistedSwrEntries(ACCOUNT_B).size).toBe(1);
  });

  it("clears every account on logout but leaves unrelated storage", () => {
    persistSwrEntries(ACCOUNT_A, cacheWith({ "/api/labels": { labels: [] } }));
    persistSwrEntries(ACCOUNT_B, cacheWith({ "/api/labels": { labels: [] } }));
    window.localStorage.setItem(
      `inbox-zero:swr:v1:${ACCOUNT_A}`,
      JSON.stringify({ "/api/labels": { labels: [] } }),
    );
    window.localStorage.setItem("unrelated", "keep-me");

    clearPersistedSwrCache();

    expect(readPersistedSwrEntries(ACCOUNT_A).size).toBe(0);
    expect(readPersistedSwrEntries(ACCOUNT_B).size).toBe(0);
    expect(
      window.localStorage.getItem(`inbox-zero:swr:v1:${ACCOUNT_A}`),
    ).toBeNull();
    expect(window.localStorage.getItem("unrelated")).toBe("keep-me");
  });

  it("blocks persisting after logout so pagehide can't resurrect data", () => {
    persistSwrEntries(ACCOUNT_A, cacheWith({ "/api/labels": { labels: [] } }));

    clearPersistedSwrCache();
    // The logout redirect fires pagehide, which persists from the warm cache.
    persistSwrEntries(ACCOUNT_A, cacheWith({ "/api/labels": { labels: [] } }));

    expect(readPersistedSwrEntries(ACCOUNT_A).size).toBe(0);
    expect(window.localStorage.length).toBe(0);
  });

  it("blocks persisting only for a cleared account", () => {
    clearPersistedSwrCacheForAccount(ACCOUNT_A);

    persistSwrEntries(ACCOUNT_A, cacheWith({ "/api/labels": { labels: [] } }));
    persistSwrEntries(ACCOUNT_B, cacheWith({ "/api/labels": { labels: [] } }));

    expect(readPersistedSwrEntries(ACCOUNT_A).size).toBe(0);
    expect(readPersistedSwrEntries(ACCOUNT_B).size).toBe(1);
  });

  it("maps snapshot storage keys back to account ids", () => {
    expect(accountIdFromSnapshotKey(`inbox-zero:swr:v2:${ACCOUNT_A}`)).toBe(
      ACCOUNT_A,
    );
    expect(accountIdFromSnapshotKey("inbox-zero:swr:v2:")).toBeNull();
    expect(accountIdFromSnapshotKey("unrelated-key")).toBeNull();
  });
});
