// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import { SWRConfig } from "swr";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { senderFollowUpAtom } from "@/store/command-palette";
import { useUnsubscribeSender } from "./use-unsubscribe-sender";

const mocks = vi.hoisted(() => ({
  blockSenders: vi.fn(),
  queueArchiveSenders: vi.fn(),
  unsubscribeSenderAction: vi.fn(),
  decrementUnsubscribeCreditAction: vi.fn(),
  setSenderStatusAction: vi.fn(),
  openModal: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    loading: vi.fn(() => "toast"),
    success: vi.fn(),
    error: vi.fn(),
    dismiss: vi.fn(),
  }),
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "account-1" }),
}));
vi.mock("@/hooks/usePremium", () => ({
  usePremium: () => ({ hasUnsubscribeAccess: true, mutate: vi.fn() }),
}));
vi.mock("@/app/(app)/premium/PremiumModal", () => ({
  usePremiumModal: () => ({
    PremiumModal: () => null,
    openModal: mocks.openModal,
  }),
}));
vi.mock("@/store/archive-sender-queue", () => ({
  useArchiveSenderQueueActions: () => ({
    queueArchiveSenders: mocks.queueArchiveSenders,
  }),
}));
vi.mock("@/app/(app)/[emailAccountId]/mail/use-block-senders", () => ({
  useBlockSenders: () => ({ blockSenders: mocks.blockSenders }),
}));
vi.mock("@/utils/actions/premium", () => ({
  decrementUnsubscribeCreditAction: mocks.decrementUnsubscribeCreditAction,
}));
vi.mock("@/utils/actions/unsubscriber", () => ({
  setSenderStatusAction: mocks.setSenderStatusAction,
  unsubscribeSenderAction: mocks.unsubscribeSenderAction,
}));

const sender = "News <news@shop.example>";

function setup({
  listUnsubscribe,
  blockedSenders = [],
}: {
  listUnsubscribe?: string;
  blockedSenders?: { id: string; kind: string; value: string }[];
}) {
  const store = createStore();
  const fetcher = vi.fn(async ([url]: [string]) =>
    url.startsWith("/api/user/blocked-senders")
      ? { blockedSenders }
      : { newsletters: [], searchedSenderStatus: null },
  );
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>
      <SWRConfig
        value={{ fetcher, provider: () => new Map(), dedupingInterval: 0 }}
      >
        {children}
      </SWRConfig>
    </Provider>
  );
  const message = {
    threadId: "thread-1",
    headers: {
      from: sender,
      ...(listUnsubscribe ? { "list-unsubscribe": listUnsubscribe } : {}),
    },
  } as never;
  const hook = renderHook(() => useUnsubscribeSender(message), { wrapper });
  return { ...hook, store };
}

describe("useUnsubscribeSender", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.decrementUnsubscribeCreditAction.mockResolvedValue({});
  });

  it("blocks a sender with no unsubscribe link, then offers Mark done all or Trash all", async () => {
    mocks.blockSenders.mockResolvedValue(true);
    const { result, store } = setup({});
    expect(result.current.unsubscribeLabel).toBe("Block sender");
    await waitFor(() =>
      expect(result.current.isUnsubscribeDisabled).toBe(false),
    );

    await act(() => result.current.onUnsubscribe());

    expect(mocks.blockSenders).toHaveBeenCalledWith({
      emailAccountId: "account-1",
      kind: "address",
      values: ["news@shop.example"],
    });
    expect(mocks.setSenderStatusAction).not.toHaveBeenCalled();
    expect(store.get(senderFollowUpAtom)).toMatchObject({
      kind: "unsubscribe",
      emailAccountId: "account-1",
      sender: "news@shop.example",
      senderName: "News",
      outcome: "blocked",
    });
  });

  it("shows a blocked sender as blocked and does nothing on Cmd+U", async () => {
    const { result } = setup({
      blockedSenders: [{ id: "b1", kind: "domain", value: "shop.example" }],
    });
    await waitFor(() =>
      expect(result.current.unsubscribeLabel).toBe("Sender blocked"),
    );
    expect(result.current.isUnsubscribeDisabled).toBe(true);
    await act(() => result.current.onUnsubscribe());
    expect(mocks.blockSenders).not.toHaveBeenCalled();
  });

  it("unsubscribes, then asks instead of archiving the sender's mail", async () => {
    mocks.unsubscribeSenderAction.mockResolvedValue({
      data: { unsubscribe: { success: true } },
    });
    const { result, store } = setup({
      listUnsubscribe: "<https://shop.example/unsubscribe>",
    });
    await waitFor(() =>
      expect(result.current.isUnsubscribeDisabled).toBe(false),
    );

    await act(() => result.current.onUnsubscribe());

    expect(mocks.unsubscribeSenderAction).toHaveBeenCalled();
    expect(mocks.queueArchiveSenders).not.toHaveBeenCalled();
    expect(store.get(senderFollowUpAtom)).toMatchObject({
      kind: "unsubscribe",
      outcome: "unsubscribed",
    });
  });

  it("offers no follow-up when the unsubscribe fails", async () => {
    mocks.unsubscribeSenderAction.mockResolvedValue({
      data: { unsubscribe: { success: false } },
    });
    const { result, store } = setup({
      listUnsubscribe: "<https://shop.example/unsubscribe>",
    });
    await waitFor(() =>
      expect(result.current.isUnsubscribeDisabled).toBe(false),
    );
    await act(() => result.current.onUnsubscribe());
    expect(store.get(senderFollowUpAtom)).toBeNull();
  });
});
