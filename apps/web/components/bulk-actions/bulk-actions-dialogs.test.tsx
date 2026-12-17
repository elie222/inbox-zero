// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createStore, Provider } from "jotai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bulkActionsOpenAtom,
  getMeToZeroOpenAtom,
} from "@/store/command-palette";
import {
  countGetMeToZeroAction,
  startGetMeToZeroAction,
  stopBulkRunAction,
  undoBulkRunAction,
} from "@/utils/actions/bulk-actions";
import type { BulkRunSummary } from "@/utils/bulk-actions/runs";
import { BulkActionsDialog } from "./BulkActionsDialog";
import { GetMeToZeroDialog } from "./GetMeToZeroDialog";

const toasts = vi.hoisted(() => ({ toastError: vi.fn(), toastUndo: vi.fn() }));
const swr = vi.hoisted(() => ({
  data: undefined as { runs: BulkRunSummary[] } | undefined,
  mutate: vi.fn(),
}));

vi.mock("@/utils/actions/bulk-actions", () => ({
  countGetMeToZeroAction: vi.fn(),
  startGetMeToZeroAction: vi.fn(),
  undoBulkRunAction: vi.fn(),
  stopBulkRunAction: vi.fn(),
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "account-1" }),
}));
vi.mock("@/components/Toast", () => toasts);
vi.mock("swr", () => ({
  default: () => ({
    data: swr.data,
    isLoading: false,
    error: undefined,
    mutate: swr.mutate,
  }),
}));

afterEach(cleanup);

function renderOpen(ui: React.ReactNode, atom: typeof getMeToZeroOpenAtom) {
  const store = createStore();
  store.set(atom, true);
  render(<Provider store={store}>{ui}</Provider>);
  return store;
}

describe("GetMeToZeroDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(countGetMeToZeroAction).mockResolvedValue({
      data: { count: 12, complete: true },
    } as never);
    vi.mocked(startGetMeToZeroAction).mockResolvedValue({
      data: { runId: "run-1" },
    } as never);
  });

  it("counts a week by default and recounts when the age changes", async () => {
    renderOpen(<GetMeToZeroDialog />, getMeToZeroOpenAtom);

    await screen.findByText("12 conversations are older than that.");
    expect(countGetMeToZeroAction).toHaveBeenCalledWith("account-1", {
      age: "1w",
      includeStarred: false,
    });

    fireEvent.click(screen.getByRole("button", { name: "3 months" }));
    await waitFor(() =>
      expect(countGetMeToZeroAction).toHaveBeenLastCalledWith("account-1", {
        age: "3m",
        includeStarred: false,
      }),
    );
  });

  it("includes starred conversations when the box is cleared", async () => {
    renderOpen(<GetMeToZeroDialog />, getMeToZeroOpenAtom);
    await screen.findByText("12 conversations are older than that.");

    fireEvent.click(screen.getByRole("checkbox"));

    await waitFor(() =>
      expect(countGetMeToZeroAction).toHaveBeenLastCalledWith("account-1", {
        age: "1w",
        includeStarred: true,
      }),
    );
  });

  it("starts the run, closes, and offers undo", async () => {
    const store = renderOpen(<GetMeToZeroDialog />, getMeToZeroOpenAtom);
    const confirm = await screen.findByRole("button", {
      name: "Mark 12 conversations done",
    });

    await act(async () => fireEvent.click(confirm));

    expect(startGetMeToZeroAction).toHaveBeenCalledWith("account-1", {
      age: "1w",
      includeStarred: false,
      description: "Get Me To Zero: older than 1 week",
    });
    expect(store.get(getMeToZeroOpenAtom)).toBe(false);
    expect(toasts.toastUndo).toHaveBeenCalledOnce();

    await act(async () => toasts.toastUndo.mock.calls[0][0].onUndo());
    expect(undoBulkRunAction).toHaveBeenCalledWith("account-1", {
      runId: "run-1",
    });
  });

  it("has nothing to confirm when nothing is that old", async () => {
    vi.mocked(countGetMeToZeroAction).mockResolvedValue({
      data: { count: 0, complete: true },
    } as never);
    renderOpen(<GetMeToZeroDialog />, getMeToZeroOpenAtom);

    const confirm = await screen.findByRole("button", {
      name: "Mark 0 conversations done",
    });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("BulkActionsDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(undoBulkRunAction).mockResolvedValue({
      data: { runId: "run-1", status: "undoing" },
    } as never);
    vi.mocked(stopBulkRunAction).mockResolvedValue({
      data: { stopped: true },
    } as never);
  });

  it("lists recent runs and undoes one", async () => {
    swr.data = {
      runs: [
        summary({
          id: "run-1",
          description: "Get Me To Zero: older than 1 week",
        }),
        summary({
          id: "run-2",
          description: "Mark every conversation in Inbox done",
          status: "running",
          canStop: true,
          canUndo: true,
          changed: 40,
        }),
      ],
    };
    renderOpen(<BulkActionsDialog />, bulkActionsOpenAtom);

    expect(screen.getByText("Get Me To Zero: older than 1 week")).toBeTruthy();
    expect(screen.getByText(/Running: 40 conversations so far/)).toBeTruthy();

    await act(async () =>
      fireEvent.click(screen.getAllByRole("button", { name: "Undo" })[0]),
    );
    expect(undoBulkRunAction).toHaveBeenCalledWith("account-1", {
      runId: "run-1",
    });
    expect(swr.mutate).toHaveBeenCalled();

    await act(async () =>
      fireEvent.click(screen.getByRole("button", { name: "Stop" })),
    );
    expect(stopBulkRunAction).toHaveBeenCalledWith("account-1", {
      runId: "run-2",
    });
  });

  it("offers to try a failed undo again", async () => {
    swr.data = {
      runs: [
        summary({
          id: "run-3",
          status: "failed",
          undoFailed: true,
          canUndo: true,
          changed: 8,
          restored: 5,
          error: "3 conversations couldn't be put back.",
        }),
      ],
    };
    renderOpen(<BulkActionsDialog />, bulkActionsOpenAtom);

    expect(screen.getByText(/Undo stopped after 5 of 8/)).toBeTruthy();
    await act(async () =>
      fireEvent.click(screen.getByRole("button", { name: "Try undo again" })),
    );
    expect(undoBulkRunAction).toHaveBeenCalledWith("account-1", {
      runId: "run-3",
    });
  });

  it("shows an empty list", () => {
    swr.data = { runs: [] };
    renderOpen(<BulkActionsDialog />, bulkActionsOpenAtom);

    expect(
      screen.getByText("No bulk actions in the last 7 days."),
    ).toBeTruthy();
  });
});

function summary(overrides: Partial<BulkRunSummary>): BulkRunSummary {
  return {
    id: "run",
    description: "",
    action: "archive_threads",
    status: "completed",
    createdAt: new Date("2026-12-17T10:00:00.000Z"),
    completedAt: null,
    changed: 12,
    restored: 0,
    undoing: false,
    undoFailed: false,
    undone: false,
    canUndo: true,
    canStop: false,
    limitReached: false,
    error: null,
    ...overrides,
  };
}
