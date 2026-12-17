import { describe, expect, it, vi } from "vitest";
import { getActiveSnooze } from "./command-palette";

describe("pending snooze", () => {
  const first = { emailAccountId: "one", threadId: "shared" };
  const second = { emailAccountId: "two", threadId: "shared" };
  const page = {
    page: "snooze" as const,
    source: "snooze" as const,
    targets: [first, second],
  };

  it("cannot submit after leaving mail or losing a selected thread", () => {
    expect(getActiveSnooze(page, undefined)).toBeUndefined();
    expect(
      getActiveSnooze(page, { snooze: { targets: [first], run: vi.fn() } }),
    ).toBeUndefined();
  });

  it("uses the refreshed reader action only for the original mailbox and thread", () => {
    const reader = {
      ...page,
      source: "readerSnooze" as const,
      targets: [first],
    };
    const run = vi.fn();
    const snooze = { targets: [first], run: vi.fn() };
    expect(
      getActiveSnooze(reader, {
        snooze,
        readerSnooze: { targets: [second], run },
      }),
    ).toBeUndefined();
    getActiveSnooze(reader, {
      snooze,
      readerSnooze: { targets: [{ ...first }], run },
    })?.(new Date());
    expect(run).toHaveBeenCalledOnce();
    expect(snooze.run).not.toHaveBeenCalled();
  });
});
