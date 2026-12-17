/** @vitest-environment jsdom */

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fill = vi.fn();
const update = vi.fn();
let calendars: { timezone: string | null } | undefined;

vi.mock("@/hooks/useCalendars", () => ({
  useCalendars: () => ({ data: calendars, mutate: vi.fn() }),
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "account-1" }),
}));
vi.mock("@/hooks/useOrgAccess", () => ({
  useOrgAccess: () => ({ isAccountOwner: true }),
}));
vi.mock("@/hooks/useProductAnalytics", () => ({
  useProductAnalytics: () => ({ captureAction: vi.fn() }),
}));
vi.mock("@/utils/actions/calendar", () => ({
  fillMissingTimezoneAction: { bind: () => "fill" },
  updateEmailAccountTimezoneAction: { bind: () => "update" },
}));
vi.mock("next-safe-action/hooks", () => ({
  useAction: (action: string) => ({
    execute: action === "fill" ? fill : update,
    isExecuting: false,
  }),
}));

import { TimezoneDetector } from "./TimezoneDetector";

describe("TimezoneDetector fillOnly", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it("saves the browser's zone when the account has none", () => {
    calendars = { timezone: null };
    render(<TimezoneDetector fillOnly />);
    expect(fill).toHaveBeenCalledWith({
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
  });

  it("never opens the change prompt on the mail screen", () => {
    calendars = { timezone: "Pacific/Chatham" };
    render(<TimezoneDetector fillOnly />);
    expect(fill).not.toHaveBeenCalled();
    expect(screen.queryByText("Timezone Change Detected")).toBeNull();
  });
});
