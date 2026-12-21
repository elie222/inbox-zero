// @vitest-environment jsdom

import { createElement } from "react";
import { act, renderHook } from "@testing-library/react";
import useSWR, { SWRConfig } from "swr";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NewsletterStatus } from "@/generated/prisma/enums";
import type { Row } from "@/app/(app)/[emailAccountId]/bulk-unsubscribe/types";
import { EMAIL_PROVIDER_RATE_LIMIT_MESSAGE } from "@/utils/error";

const {
  blockSenderActionMock,
  setSenderStatusActionMock,
  unsubscribeSenderActionMock,
  decrementCreditMock,
  queueArchiveSendersMock,
  addToArchiveSenderThreadQueueMock,
  enqueueThreadMailMutationBatchMock,
  fetchAllSenderThreadsMock,
  toastErrorMock,
  toastSuccessMock,
  captureExceptionMock,
} = vi.hoisted(() => ({
  blockSenderActionMock: vi.fn(),
  setSenderStatusActionMock: vi.fn(),
  unsubscribeSenderActionMock: vi.fn(),
  decrementCreditMock: vi.fn(),
  queueArchiveSendersMock: vi.fn(),
  addToArchiveSenderThreadQueueMock: vi.fn(),
  enqueueThreadMailMutationBatchMock: vi.fn(),
  fetchAllSenderThreadsMock: vi.fn(),
  toastErrorMock: vi.fn(),
  toastSuccessMock: vi.fn(),
  captureExceptionMock: vi.fn(),
}));

vi.mock("@/utils/actions/unsubscriber", () => ({
  setSenderStatusAction: setSenderStatusActionMock,
  unsubscribeSenderAction: unsubscribeSenderActionMock,
}));

vi.mock("@/utils/actions/block", () => ({
  blockSenderAction: blockSenderActionMock,
}));

vi.mock("@/utils/actions/premium", () => ({
  decrementUnsubscribeCreditAction: decrementCreditMock,
}));

vi.mock("@/store/archive-sender-queue", () => ({
  addToArchiveSenderThreadQueue: addToArchiveSenderThreadQueueMock,
  useArchiveSenderQueueActions: () => ({
    queueArchiveSenders: queueArchiveSendersMock,
  }),
}));

vi.mock("@/store/fetch-sender-threads", () => ({
  fetchAllSenderThreads: fetchAllSenderThreadsMock,
}));

vi.mock("@/utils/mail-engine/thread-mail-mutations", () => ({
  enqueueThreadMailMutationBatch: enqueueThreadMailMutationBatchMock,
}));

vi.mock("@/utils/actions/mail-bulk-action", () => ({
  bulkArchiveAction: vi.fn(),
  bulkTrashAction: vi.fn(),
}));

vi.mock("@/hooks/useProductAnalytics", () => ({
  useProductAnalytics: () => ({ captureAction: vi.fn() }),
}));

vi.mock("next-safe-action/hooks", () => ({
  useAction: () => ({ executeAsync: vi.fn(), isExecuting: false }),
}));

vi.mock("@/utils/error", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/utils/error")>();
  return { ...original, captureException: captureExceptionMock };
});

vi.mock("@/components/Toast", () => ({
  toastSuccess: toastSuccessMock,
  toastError: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: toastErrorMock,
    loading: vi.fn(),
    promise: vi.fn(),
  },
}));

import {
  useApproveButton,
  useAutoArchive,
  useBulkAutoArchive,
  useBulkUnsubscribe,
  useDeleteAllFromSender,
  useUnsubscribe,
} from "./hooks";

const EMAIL_ACCOUNT_ID = "email-account-1";
const SENDER = "news@example.com";

function getRow(overrides: Partial<Row> = {}): Row {
  return { name: SENDER, ...overrides };
}

const sharedHookArgs = {
  emailAccountId: EMAIL_ACCOUNT_ID,
  hasUnsubscribeAccess: true,
  mutate: vi.fn().mockResolvedValue(undefined),
  posthog: { capture: vi.fn() } as never,
  refetchPremium: vi.fn().mockResolvedValue(undefined),
};

describe("bulk unsubscribe hooks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setSenderStatusActionMock.mockResolvedValue({
      data: { autoArchived: true },
    });
    decrementCreditMock.mockResolvedValue(undefined);
    blockSenderActionMock.mockResolvedValue({
      data: { id: "b1", value: SENDER, kind: "address", movesTo: "trash" },
    });
    queueArchiveSendersMock.mockResolvedValue(1);
    addToArchiveSenderThreadQueueMock.mockResolvedValue(undefined);
    enqueueThreadMailMutationBatchMock.mockResolvedValue({
      batchId: "batch",
      mutations: [],
    });
    fetchAllSenderThreadsMock.mockResolvedValue({ threads: [] });
  });

  describe("useDeleteAllFromSender", () => {
    it("queues every exact sender thread snapshot before clearing loading", async () => {
      const threads = [
        { id: "thread-1", messages: [{ id: "message-1" }] },
        { id: "thread-2", messages: [{ id: "message-2" }] },
      ];
      fetchAllSenderThreadsMock.mockResolvedValue({ threads });
      const posthog = { capture: vi.fn() };
      const { result } = renderHook(() =>
        useDeleteAllFromSender({
          item: getRow(),
          posthog: posthog as never,
          emailAccountId: EMAIL_ACCOUNT_ID,
        }),
      );

      await act(async () => result.current.onDeleteAll());

      expect(fetchAllSenderThreadsMock).toHaveBeenCalledWith({
        sender: SENDER,
        scope: "all",
        emailAccountId: EMAIL_ACCOUNT_ID,
      });
      expect(enqueueThreadMailMutationBatchMock).toHaveBeenCalledWith({
        emailAccountId: EMAIL_ACCOUNT_ID,
        payload: { kind: "trash" },
        threads,
      });
      expect(result.current.deleteAllLoading).toBe(false);
    });

    it("handles durable storage rejection and still clears loading", async () => {
      fetchAllSenderThreadsMock.mockResolvedValue({
        threads: [{ id: "thread-1", messages: [{ id: "message-1" }] }],
      });
      enqueueThreadMailMutationBatchMock.mockRejectedValue(
        new Error("storage unavailable"),
      );
      const { result } = renderHook(() =>
        useDeleteAllFromSender({
          item: getRow(),
          posthog: { capture: vi.fn() } as never,
          emailAccountId: EMAIL_ACCOUNT_ID,
        }),
      );

      await act(async () => result.current.onDeleteAll());

      expect(result.current.deleteAllLoading).toBe(false);
      expect(captureExceptionMock).toHaveBeenCalledWith(
        expect.objectContaining({ message: "storage unavailable" }),
      );
    });
  });

  describe("useAutoArchive", () => {
    it("sets the auto archive status and queues the sender's mail", async () => {
      const { result } = renderHook(() =>
        useAutoArchive({ item: getRow(), ...sharedHookArgs }),
      );

      await act(async () => {
        await result.current.onAutoArchive();
      });

      expect(setSenderStatusActionMock).toHaveBeenCalledWith(EMAIL_ACCOUNT_ID, {
        senderEmail: SENDER,
        status: NewsletterStatus.AUTO_ARCHIVED,
        labelId: undefined,
        labelName: undefined,
      });
      expect(queueArchiveSendersMock).toHaveBeenCalledWith({
        senders: [SENDER],
      });
      expect(addToArchiveSenderThreadQueueMock).not.toHaveBeenCalled();
    });

    it("passes the label through so archived mail is labelled", async () => {
      const { result } = renderHook(() =>
        useAutoArchive({ item: getRow(), ...sharedHookArgs }),
      );

      await act(async () => {
        await result.current.onAutoArchiveAndLabel("label-1", "Newsletters");
      });

      expect(setSenderStatusActionMock).toHaveBeenCalledWith(EMAIL_ACCOUNT_ID, {
        senderEmail: SENDER,
        status: NewsletterStatus.AUTO_ARCHIVED,
        labelId: "label-1",
        labelName: "Newsletters",
      });
      expect(addToArchiveSenderThreadQueueMock).toHaveBeenCalledWith({
        sender: SENDER,
        labelId: "label-1",
        emailAccountId: EMAIL_ACCOUNT_ID,
      });
      expect(queueArchiveSendersMock).not.toHaveBeenCalled();
    });

    it("clears the status when disabling auto archive", async () => {
      const { result } = renderHook(() =>
        useAutoArchive({
          item: getRow({
            status: NewsletterStatus.AUTO_ARCHIVED,
            autoArchived: { id: "filter-1" },
          }),
          ...sharedHookArgs,
        }),
      );

      await act(async () => {
        await result.current.onDisableAutoArchive();
      });

      expect(setSenderStatusActionMock).toHaveBeenCalledWith(EMAIL_ACCOUNT_ID, {
        senderEmail: SENDER,
        status: null,
      });
    });

    it("surfaces a failure to enable auto archive instead of reporting success", async () => {
      setSenderStatusActionMock.mockResolvedValue({
        serverError: "Filter creation failed",
      });

      const { result } = renderHook(() =>
        useAutoArchive({ item: getRow(), ...sharedHookArgs }),
      );

      await act(async () => {
        await result.current.onAutoArchive();
      });

      expect(toastErrorMock).toHaveBeenCalled();
      expect(queueArchiveSendersMock).not.toHaveBeenCalled();
    });
  });

  describe("useBulkAutoArchive", () => {
    it("stops after a provider rate limit and leaves remaining senders selected", async () => {
      setSenderStatusActionMock
        .mockResolvedValueOnce({ data: { autoArchived: true } })
        .mockResolvedValueOnce({
          serverError: EMAIL_PROVIDER_RATE_LIMIT_MESSAGE,
        });
      const onDeselectItem = vi.fn();

      const { result } = renderHook(() =>
        useBulkAutoArchive({
          ...sharedHookArgs,
          filter: "all",
          onDeselectItem,
        }),
      );

      await act(async () => {
        await result.current.onBulkAutoArchive([
          getRow({ name: "first@example.com" }),
          getRow({ name: "second@example.com" }),
          getRow({ name: "third@example.com" }),
        ]);
      });

      expect(setSenderStatusActionMock).toHaveBeenCalledTimes(2);
      expect(queueArchiveSendersMock).toHaveBeenCalledTimes(1);
      expect(onDeselectItem).toHaveBeenCalledOnce();
      expect(onDeselectItem).toHaveBeenCalledWith("first@example.com");
      expect(toastErrorMock).toHaveBeenCalledWith(
        EMAIL_PROVIDER_RATE_LIMIT_MESSAGE,
        expect.objectContaining({
          description: "1 of 3 completed; stopped to avoid more requests",
        }),
      );
    });
  });

  describe("useBulkUnsubscribe", () => {
    it("stops automatic unsubscribes after a provider rate limit and revalidates once", async () => {
      unsubscribeSenderActionMock
        .mockResolvedValueOnce({ data: { unsubscribe: { success: true } } })
        .mockResolvedValueOnce({
          serverError: EMAIL_PROVIDER_RATE_LIMIT_MESSAGE,
        });
      const mutate = vi.fn().mockResolvedValue(undefined);
      const onDeselectItem = vi.fn();

      const { result } = renderHook(() =>
        useBulkUnsubscribe({
          ...sharedHookArgs,
          mutate,
          filter: "all",
          onDeselectItem,
        }),
      );

      await act(async () => {
        await result.current.onBulkUnsubscribe([
          getRow({
            name: "first@example.com",
            unsubscribeLink: "https://example.com/unsubscribe/first",
          }),
          getRow({
            name: "second@example.com",
            unsubscribeLink: "https://example.com/unsubscribe/second",
          }),
          getRow({
            name: "third@example.com",
            unsubscribeLink: "https://example.com/unsubscribe/third",
          }),
        ]);
      });

      expect(unsubscribeSenderActionMock).toHaveBeenCalledTimes(2);
      expect(queueArchiveSendersMock).toHaveBeenCalledTimes(1);
      expect(onDeselectItem).toHaveBeenCalledOnce();
      expect(onDeselectItem).toHaveBeenCalledWith("first@example.com");
      expect(
        mutate.mock.calls.filter((call) => call.length === 0),
      ).toHaveLength(1);
      expect(toastErrorMock).toHaveBeenCalledWith(
        EMAIL_PROVIDER_RATE_LIMIT_MESSAGE,
        expect.objectContaining({
          description: "1 of 3 completed; stopped to avoid more requests",
        }),
      );
    });

    it("blocks senders without an automatic unsubscribe link instead of auto archiving them", async () => {
      const { result } = renderHook(() =>
        useBulkUnsubscribe({
          ...sharedHookArgs,
          filter: "all",
          onDeselectItem: vi.fn(),
        }),
      );

      await act(async () => {
        await result.current.onBulkUnsubscribe([
          getRow({ name: "nolink@example.com" }),
        ]);
      });

      expect(blockSenderActionMock).toHaveBeenCalledWith(EMAIL_ACCOUNT_ID, {
        value: "nolink@example.com",
        kind: "address",
      });
      expect(setSenderStatusActionMock).toHaveBeenCalledWith(EMAIL_ACCOUNT_ID, {
        senderEmail: "nolink@example.com",
        status: NewsletterStatus.UNSUBSCRIBED,
      });
      expect(setSenderStatusActionMock).not.toHaveBeenCalledWith(
        EMAIL_ACCOUNT_ID,
        expect.objectContaining({ status: NewsletterStatus.AUTO_ARCHIVED }),
      );
      expect(decrementCreditMock).not.toHaveBeenCalled();
    });

    it("counts a sender that rejects automatic unsubscribe as a failure without reporting it", async () => {
      unsubscribeSenderActionMock.mockResolvedValue({
        data: { unsubscribe: { success: false } },
      });

      const { result } = renderHook(() =>
        useBulkUnsubscribe({ ...sharedHookArgs, filter: "all" }),
      );

      let outcome: Awaited<ReturnType<typeof result.current.onBulkUnsubscribe>>;
      await act(async () => {
        outcome = await result.current.onBulkUnsubscribe([
          getRow({ unsubscribeLink: "https://example.com/unsubscribe" }),
        ]);
      });

      expect(outcome!).toEqual(
        expect.objectContaining({ successCount: 0, failureCount: 1 }),
      );
      expect(captureExceptionMock).not.toHaveBeenCalled();
      expect(decrementCreditMock).not.toHaveBeenCalled();
    });

    it("keeps unsubscribing after the SWR provider unmounts mid-run", async () => {
      let resolveFirst: (value: unknown) => void = () => {};
      unsubscribeSenderActionMock
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveFirst = resolve;
            }),
        )
        .mockResolvedValue({ data: { unsubscribe: { success: true } } });

      const provider = new Map();
      const { result, unmount } = renderHook(
        () => {
          const { mutate } = useSWR("/api/user/stats/newsletters", () => ({
            newsletters: [],
          }));
          return useBulkUnsubscribe({
            ...sharedHookArgs,
            mutate,
            filter: "all",
          });
        },
        {
          wrapper: ({ children }) =>
            createElement(
              SWRConfig,
              { value: { provider: () => provider } },
              children,
            ),
        },
      );

      const run = result.current.onBulkUnsubscribe([
        getRow({
          name: "first@example.com",
          unsubscribeLink: "https://example.com/unsubscribe/first",
        }),
        getRow({
          name: "second@example.com",
          unsubscribeLink: "https://example.com/unsubscribe/second",
        }),
      ]);

      unmount();
      resolveFirst({ data: { unsubscribe: { success: true } } });

      await expect(run).resolves.toEqual(
        expect.objectContaining({ successCount: 2, failureCount: 0 }),
      );
      expect(unsubscribeSenderActionMock).toHaveBeenCalledTimes(2);
      expect(captureExceptionMock).not.toHaveBeenCalled();
    });
  });

  describe("useApproveButton", () => {
    it("approves a sender that has no status", async () => {
      const { result } = renderHook(() =>
        useApproveButton({
          item: getRow(),
          mutate: vi.fn().mockResolvedValue(undefined),
          posthog: { capture: vi.fn() } as never,
          emailAccountId: EMAIL_ACCOUNT_ID,
          filter: "unhandled",
        }),
      );

      await act(async () => {
        await result.current.onApprove();
      });

      expect(setSenderStatusActionMock).toHaveBeenCalledWith(EMAIL_ACCOUNT_ID, {
        senderEmail: SENDER,
        status: NewsletterStatus.APPROVED,
      });
    });

    it("clears the status when unapproving an approved sender", async () => {
      const { result } = renderHook(() =>
        useApproveButton({
          item: getRow({ status: NewsletterStatus.APPROVED }),
          mutate: vi.fn().mockResolvedValue(undefined),
          posthog: { capture: vi.fn() } as never,
          emailAccountId: EMAIL_ACCOUNT_ID,
          filter: "approved",
        }),
      );

      await act(async () => {
        await result.current.onApprove();
      });

      expect(setSenderStatusActionMock).toHaveBeenCalledWith(EMAIL_ACCOUNT_ID, {
        senderEmail: SENDER,
        status: null,
      });
    });
  });

  describe("useUnsubscribe", () => {
    it("clears the status when resubscribing to an unsubscribed sender", async () => {
      const { result } = renderHook(() =>
        useUnsubscribe({
          item: getRow({ status: NewsletterStatus.UNSUBSCRIBED }),
          ...sharedHookArgs,
        }),
      );

      await act(async () => {
        await result.current.onUnsubscribe();
      });

      expect(setSenderStatusActionMock).toHaveBeenCalledWith(EMAIL_ACCOUNT_ID, {
        senderEmail: SENDER,
        status: null,
      });
      expect(unsubscribeSenderActionMock).not.toHaveBeenCalled();
    });

    it("blocks the sender when there is no unsubscribe link to use", async () => {
      const { result } = renderHook(() =>
        useUnsubscribe({ item: getRow(), ...sharedHookArgs }),
      );

      await act(async () => {
        await result.current.onUnsubscribe();
      });

      // The same Block as the mail screen, not an auto-archive filter.
      expect(blockSenderActionMock).toHaveBeenCalledWith(EMAIL_ACCOUNT_ID, {
        value: SENDER,
        kind: "address",
      });
      expect(setSenderStatusActionMock).toHaveBeenCalledTimes(1);
      expect(setSenderStatusActionMock).toHaveBeenCalledWith(EMAIL_ACCOUNT_ID, {
        senderEmail: SENDER,
        status: NewsletterStatus.UNSUBSCRIBED,
      });
      expect(decrementCreditMock).not.toHaveBeenCalled();
      expect(unsubscribeSenderActionMock).not.toHaveBeenCalled();
      expect(queueArchiveSendersMock).toHaveBeenCalledWith({
        senders: [SENDER],
      });
      expect(toastSuccessMock).toHaveBeenCalledWith({
        description: "Sender blocked. New mail goes to Trash.",
      });
    });

    it("reports a failed block instead of marking the sender handled", async () => {
      blockSenderActionMock.mockResolvedValue({
        serverError: "Couldn't create the filter",
      });
      const { result } = renderHook(() =>
        useUnsubscribe({ item: getRow(), ...sharedHookArgs }),
      );

      await act(async () => {
        await result.current.onUnsubscribe();
      });

      expect(setSenderStatusActionMock).not.toHaveBeenCalled();
      expect(queueArchiveSendersMock).not.toHaveBeenCalled();
      expect(toastSuccessMock).not.toHaveBeenCalled();
    });

    it("does nothing without unsubscribe access", async () => {
      const { result } = renderHook(() =>
        useUnsubscribe({
          item: getRow(),
          ...sharedHookArgs,
          hasUnsubscribeAccess: false,
        }),
      );

      await act(async () => {
        await result.current.onUnsubscribe();
      });

      expect(setSenderStatusActionMock).not.toHaveBeenCalled();
    });

    it("shows provider rate limits without reporting them as unexpected", async () => {
      unsubscribeSenderActionMock.mockResolvedValue({
        serverError: EMAIL_PROVIDER_RATE_LIMIT_MESSAGE,
      });

      const { result } = renderHook(() =>
        useUnsubscribe({
          item: getRow({
            unsubscribeLink: "https://example.com/unsubscribe",
          }),
          ...sharedHookArgs,
        }),
      );

      await act(async () => {
        await result.current.onUnsubscribe();
      });

      expect(toastErrorMock).toHaveBeenCalledWith(
        EMAIL_PROVIDER_RATE_LIMIT_MESSAGE,
        // The sender was not unsubscribed, so their own page is still offered.
        expect.objectContaining({
          action: expect.objectContaining({ label: "Open page" }),
        }),
      );
      expect(captureExceptionMock).not.toHaveBeenCalled();
      expect(queueArchiveSendersMock).not.toHaveBeenCalled();
    });
  });
});
