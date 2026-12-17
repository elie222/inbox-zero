import { describe, expect, it } from "vitest";
import { nextDueRefreshMs, uniqueReminders } from "./reminders-refresh";

// setTimeout stores its delay as a signed 32-bit integer.
const BROWSER_TIMER_LIMIT_MS = 2_147_483_647;

const NOW = Date.parse("2026-12-17T12:00:00Z");

function page(...scheduledFor: (string | null)[]) {
  return {
    threads: scheduledFor.map((date, index) => ({
      id: `s-${date}-${index}`,
      threadId: `t${index}`,
      scheduledFor: date,
      status: "PENDING" as const,
      mode: date ? ("regardless" as const) : ("someday" as const),
    })),
    nextCursor: null,
  };
}

describe("nextDueRefreshMs", () => {
  it("schedules a refresh before the first response arrives", () => {
    expect(nextDueRefreshMs(undefined, NOW)).toBeGreaterThan(0);
  });

  it("refreshes shortly after the next reminder is due", () => {
    expect(nextDueRefreshMs([page("2026-12-17T12:10:00Z")], NOW)).toBe(
      10 * 60_000 + 5000,
    );
  });

  it("stays within the browser timer limit for a distant reminder", () => {
    expect(nextDueRefreshMs([page("2027-03-01T12:00:00Z")], NOW)).toBe(
      BROWSER_TIMER_LIMIT_MS,
    );
  });

  it("only polls slowly for Someday reminders, which have no date", () => {
    expect(nextDueRefreshMs([page(null, null)], NOW)).toBe(60_000);
  });

  it("times the refresh by the dated reminder next to Someday ones", () => {
    expect(nextDueRefreshMs([page(null, "2026-12-17T12:10:00Z")], NOW)).toBe(
      10 * 60_000 + 5000,
    );
  });

  it("keeps polling an empty list, so a reminder set elsewhere shows up", () => {
    expect(nextDueRefreshMs([page()], NOW)).toBe(60_000);
  });
});

describe("uniqueReminders", () => {
  it("drops a reminder that two pages both returned", () => {
    const first = page("2026-12-18T08:00:00Z");
    const second = { ...first, threads: [...first.threads] };
    expect(uniqueReminders([first, second])).toHaveLength(1);
  });
});
