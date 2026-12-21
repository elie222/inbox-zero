import { describe, expect, it } from "vitest";
import { SOMEDAY_UNTIL_MS } from "@inboxzero/mail-core/commands";
import { mutationPayloadToChange } from "./mutation-change";

describe("mutationPayloadToChange", () => {
  it("maps list mutation kinds onto engine changes", () => {
    expect(mutationPayloadToChange({ kind: "unarchive" })).toEqual({
      kind: "unarchive",
    });
    expect(mutationPayloadToChange({ kind: "untrash" })).toEqual({
      kind: "restore_from_trash",
    });
    expect(
      mutationPayloadToChange({ kind: "set_read_state", read: true }),
    ).toEqual({ kind: "set_read", read: true });
    expect(
      mutationPayloadToChange({ kind: "set_starred_state", starred: false }),
    ).toEqual({ kind: "set_starred", starred: false });
    expect(
      mutationPayloadToChange({
        kind: "snooze",
        scheduledFor: "2026-09-18T12:00:00.000Z",
      }),
    ).toEqual({
      kind: "snooze",
      untilMs: Date.parse("2026-09-18T12:00:00.000Z"),
    });
  });

  it("keeps the Remind me mode, and gives Someday no date", () => {
    expect(
      mutationPayloadToChange({
        kind: "snooze",
        scheduledFor: "2026-09-18T12:00:00.000Z",
        mode: "if_no_reply",
      }),
    ).toEqual({
      kind: "snooze",
      untilMs: Date.parse("2026-09-18T12:00:00.000Z"),
      mode: "if_no_reply",
    });
    expect(
      mutationPayloadToChange({
        kind: "snooze",
        scheduledFor: "",
        mode: "someday",
      }),
    ).toEqual({ kind: "snooze", untilMs: SOMEDAY_UNTIL_MS, mode: "someday" });
  });
});
