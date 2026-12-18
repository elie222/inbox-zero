// @vitest-environment jsdom

import type { ReactNode } from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { SWRConfig } from "swr";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useSenderRecentConversations } from "./use-sender-recent-conversations";

type EngineInput = {
  emailAccountId: string;
  query: { fromEmail?: string; toEmail?: string };
  enabled: boolean;
};

const mocks = vi.hoisted(() => ({
  client: null as object | null,
  emailAccountId: "account-1",
  engineThreads: { from: [] as unknown[], to: [] as unknown[] },
  engineInputs: [] as EngineInput[],
}));

vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: mocks.emailAccountId }),
}));
vi.mock("@inboxzero/mail-react/MailEngineProvider", () => ({
  useOptionalMailClient: () => mocks.client,
}));
vi.mock("./use-engine-mail-threads", () => ({
  useEngineMailThreads: (input: EngineInput) => {
    mocks.engineInputs.push(input);
    const threads = input.query.toEmail
      ? mocks.engineThreads.to
      : mocks.engineThreads.from;
    return {
      threads: input.enabled ? threads : [],
      isLoading: false,
      error: undefined,
    };
  },
}));

function makeThread(id: string, subject: string, day: number) {
  return {
    id,
    snippet: subject,
    messages: [
      {
        id: `${id}-m1`,
        snippet: subject,
        internalDate: String(Date.UTC(2026, 0, day)),
        labelIds: ["INBOX"],
        headers: { subject },
      },
    ],
  };
}

const fromThread = makeThread("thread-2", "Catch up", 2);
const sentOnlyThread = makeThread("thread-3", "Proposal", 3);

describe("useSenderRecentConversations", () => {
  beforeEach(() => {
    mocks.client = null;
    mocks.emailAccountId = "account-1";
    mocks.engineThreads = { from: [], to: [] };
    mocks.engineInputs = [];
  });

  it("reads both directions from the local mail store", () => {
    mocks.client = {};
    mocks.engineThreads = {
      from: [fromThread],
      to: [sentOnlyThread, fromThread],
    };
    const fetcher = vi.fn();

    const { result } = renderHook(
      () => useSenderRecentConversations({ senderEmail: "ada@example.com" }),
      { wrapper: swr(fetcher) },
    );

    const queries = mocks.engineInputs.map((input) => input.query);
    expect(queries).toContainEqual({
      type: "all",
      fromEmail: "ada@example.com",
      limit: 6,
    });
    expect(queries).toContainEqual({
      type: "all",
      toEmail: "ada@example.com",
      limit: 6,
    });
    expect(
      mocks.engineInputs.every(
        (input) => input.enabled && input.emailAccountId === "account-1",
      ),
    ).toBe(true);
    expect(result.current.conversations.map((c) => c.subject)).toEqual([
      "Proposal",
      "Catch up",
    ]);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("lists a thread the user sent to the contact that was never answered", async () => {
    const fetcher = vi.fn(async (key: [string, string]) =>
      key[0].includes("toEmail=")
        ? { threads: [sentOnlyThread] }
        : { threads: [] },
    );

    const { result } = renderHook(
      () => useSenderRecentConversations({ senderEmail: "ada@example.com" }),
      { wrapper: swr(fetcher) },
    );

    await waitFor(() =>
      expect(result.current.conversations.map((c) => c.threadId)).toEqual([
        "thread-3",
      ]),
    );
  });

  it("searches the provider for the shown account when there is no local store", async () => {
    mocks.emailAccountId = "account-2";
    const fetcher = vi.fn().mockResolvedValue({ threads: [fromThread] });

    const { result } = renderHook(
      () =>
        useSenderRecentConversations({
          senderEmail: "ada@example.com",
          excludeThreadId: "thread-1",
        }),
      { wrapper: swr(fetcher) },
    );

    await waitFor(() => expect(result.current.conversations).toHaveLength(1));
    const keys = fetcher.mock.calls.map(([key]) => key as [string, string]);
    expect(keys).toHaveLength(2);
    for (const [url, accountId] of keys) {
      expect(url).toContain("/api/threads?");
      expect(url).toContain("type=all");
      expect(url).toContain("view=list");
      expect(accountId).toBe("account-2");
    }
    expect(
      keys.some(([url]) => url.includes("fromEmail=ada%40example.com")),
    ).toBe(true);
    expect(
      keys.some(([url]) => url.includes("toEmail=ada%40example.com")),
    ).toBe(true);
  });

  it("keeps the found conversations when one direction fails", async () => {
    const fetcher = vi.fn(async (key: [string, string]) => {
      if (key[0].includes("toEmail=")) throw new Error("failed");
      return { threads: [fromThread] };
    });

    const { result } = renderHook(
      () => useSenderRecentConversations({ senderEmail: "ada@example.com" }),
      { wrapper: swr(fetcher) },
    );

    await waitFor(() => expect(result.current.conversations).toHaveLength(1));
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.error).toBeUndefined();
  });

  it("asks only for mail from a sender whose address is not a full address", async () => {
    const fetcher = vi.fn().mockResolvedValue({ threads: [] });

    renderHook(
      () => useSenderRecentConversations({ senderEmail: "not-an-address" }),
      { wrapper: swr(fetcher) },
    );

    await waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    expect((fetcher.mock.calls[0][0] as [string, string])[0]).toContain(
      "fromEmail=",
    );
  });
});

function swr(fetcher: (...args: never[]) => unknown) {
  return ({ children }: { children: ReactNode }) => (
    <SWRConfig
      value={{
        fetcher,
        provider: () => new Map(),
        dedupingInterval: 0,
        shouldRetryOnError: false,
      }}
    >
      {children}
    </SWRConfig>
  );
}
