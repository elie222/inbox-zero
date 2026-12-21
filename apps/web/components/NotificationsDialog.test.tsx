// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotificationsDialog } from "./NotificationsDialog";

const state = vi.hoisted(() => ({
  accounts: [] as { id: string; email: string }[],
  settings: undefined as
    | {
        mode: string | null;
        splits: { id: string; name: string; notify: boolean }[];
      }
    | undefined,
  swrKeys: [] as unknown[],
}));

vi.mock("swr", () => ({
  default: (key: unknown) => {
    state.swrKeys.push(key);
    return {
      data: key ? state.settings : undefined,
      isLoading: false,
      mutate: vi.fn(),
    };
  },
}));
vi.mock("@/hooks/useAccounts", () => ({
  useAccounts: () => ({ data: { emailAccounts: state.accounts } }),
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "account-1" }),
}));
vi.mock("@/utils/actions/notification-settings", () => ({
  updateNotificationSettingsAction: vi.fn(),
}));

describe("NotificationsDialog", () => {
  beforeEach(() => {
    state.accounts = [{ id: "account-1", email: "first@example.com" }];
    state.settings = { mode: "HIGH_PRIORITY", splits: [] };
    state.swrKeys = [];
  });

  afterEach(() => cleanup());

  it("names the account whose notifications it changes", () => {
    render(<NotificationsDialog open onOpenChange={() => {}} />);
    expect(screen.getByText(/first@example\.com/)).toBeTruthy();
    expect(state.swrKeys).toContainEqual([
      "/api/mail/notifications",
      "account-1",
    ]);
    expect(screen.queryByLabelText("Account")).toBeNull();
  });

  it("offers an account picker when there are several accounts", () => {
    state.accounts = [
      { id: "account-1", email: "first@example.com" },
      { id: "account-2", email: "second@example.com" },
    ];
    render(<NotificationsDialog open onOpenChange={() => {}} />);
    expect(screen.getByLabelText("Account")).toBeTruthy();
  });

  it("says what each channel does before a mode is picked", () => {
    state.settings = { mode: null, splits: [] };
    render(<NotificationsDialog open onOpenChange={() => {}} />);
    expect(screen.getByText(/No mode picked yet/)).toBeTruthy();
    for (const radio of screen.getAllByRole("radio")) {
      expect(radio.getAttribute("aria-checked")).toBe("false");
    }
  });
});
