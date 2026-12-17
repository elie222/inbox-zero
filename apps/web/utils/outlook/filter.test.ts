import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import {
  createBlockFilter,
  getBlockRuleName,
  hasFilter,
} from "@/utils/outlook/filter";

vi.mock("@/utils/outlook/retry", () => ({
  withMicrosoftGraphWriteRetry: <T>(operation: () => Promise<T>) => operation(),
}));

const logger = createTestLogger();

function makeClient({
  post,
  rules = [],
}: {
  post: ReturnType<typeof vi.fn>;
  rules?: { id: string; displayName: string }[];
}) {
  const api = vi.fn((path: string) => {
    if (path === "/me/mailFolders/junkemail") {
      return {
        select: () => ({ get: async () => ({ id: "junk-folder-id" }) }),
      };
    }
    return { post, get: async () => ({ value: rules }) };
  });
  return { client: { getClient: () => ({ api }) }, api };
}

describe("createBlockFilter (Outlook)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("moves an address's mail to Junk Email with an exact sender match", async () => {
    const post = vi.fn().mockResolvedValue({ id: "rule-1" });
    const { client } = makeClient({ post });

    await expect(
      createBlockFilter({
        client: client as never,
        from: "news@example.com",
        logger,
      }),
    ).resolves.toEqual({ filterId: "rule-1" });

    expect(post).toHaveBeenCalledWith({
      displayName: "Block news@example.com",
      sequence: 1,
      isEnabled: true,
      conditions: {
        fromAddresses: [{ emailAddress: { address: "news@example.com" } }],
      },
      actions: { moveToFolder: "junk-folder-id", stopProcessingRules: true },
    });
  });

  it("matches every sender at a domain, as text", async () => {
    // Graph has no exact-domain condition: senderContains "@example.com" also
    // catches "@example.com.au" and "@example.community". blockSender reports
    // this as matchesLongerDomains so the UI and MCP tool can say so.
    const post = vi.fn().mockResolvedValue({ id: "rule-2" });
    const { client } = makeClient({ post });

    await createBlockFilter({
      client: client as never,
      from: "@example.com",
      logger,
    });

    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({
        conditions: { senderContains: ["@example.com"] },
      }),
    );
  });

  it("reuses an existing block rule instead of adding a second one", async () => {
    // Outlook accepts two rules with the same name, so a re-block must not POST.
    const post = vi.fn().mockResolvedValue({ id: "duplicate" });
    const { client } = makeClient({
      post,
      rules: [
        { id: "other", displayName: "Filter for a@example.com" },
        { id: "rule-3", displayName: getBlockRuleName("a@example.com") },
      ],
    });

    await expect(
      createBlockFilter({
        client: client as never,
        from: "a@example.com",
        logger,
      }),
    ).resolves.toEqual({ filterId: "rule-3" });
    expect(post).not.toHaveBeenCalled();
  });

  it("finds the rule after Graph reports it already exists", async () => {
    const post = vi.fn().mockRejectedValue(new Error("rule already exists"));
    const get = vi
      .fn()
      .mockResolvedValueOnce({ value: [] })
      .mockResolvedValueOnce({
        value: [
          { id: "rule-4", displayName: getBlockRuleName("b@example.com") },
        ],
      });
    const api = vi.fn((path: string) =>
      path === "/me/mailFolders/junkemail"
        ? { select: () => ({ get: async () => ({ id: "junk-folder-id" }) }) }
        : { post, get },
    );

    await expect(
      createBlockFilter({
        client: { getClient: () => ({ api }) } as never,
        from: "b@example.com",
        logger,
      }),
    ).resolves.toEqual({ filterId: "rule-4" });
  });
});

describe("hasFilter (Outlook)", () => {
  it("is true while the rule exists and false once Outlook reports it gone", async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce({ id: "rule-1" })
      .mockRejectedValueOnce(
        Object.assign(new Error("not found"), { statusCode: 404 }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error("server"), { statusCode: 500 }),
      );
    const api = vi.fn(() => ({ select: () => ({ get }) }));
    const client = { getClient: () => ({ api }) } as never;

    await expect(hasFilter({ client, id: "rule-1" })).resolves.toBe(true);
    await expect(hasFilter({ client, id: "rule-1" })).resolves.toBe(false);
    await expect(hasFilter({ client, id: "rule-1" })).rejects.toThrow("server");
    expect(api).toHaveBeenCalledWith(
      "/me/mailFolders/inbox/messageRules/rule-1",
    );
  });
});
