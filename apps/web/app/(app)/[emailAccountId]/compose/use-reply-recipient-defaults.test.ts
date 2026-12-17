// @vitest-environment jsdom

import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useReplyRecipientDefaults } from "./use-reply-recipient-defaults";

describe("useReplyRecipientDefaults", () => {
  it("adds Reply all's people to an open reply and keeps the user's edits", () => {
    const values: Record<"to" | "cc", string> = {
      to: "anna@example.com",
      cc: "dan@example.com",
    };
    const form = {
      getValues: (field: "to" | "cc") => values[field],
      setValue: (field: "to" | "cc", value: string) => {
        values[field] = value;
      },
    };
    const { rerender } = renderHook(
      ({ cc }: { cc: string }) =>
        useReplyRecipientDefaults({ to: "anna@example.com", cc, ...form }),
      { initialProps: { cc: "" } },
    );
    expect(values.cc).toBe("dan@example.com");

    rerender({ cc: "ben@example.com" });

    expect(values).toEqual({
      to: "anna@example.com",
      cc: "dan@example.com,ben@example.com",
    });
  });

  it("leaves the form alone while the defaults stay the same", () => {
    let writes = 0;
    const { rerender } = renderHook(() =>
      useReplyRecipientDefaults({
        to: "anna@example.com",
        cc: "ben@example.com",
        getValues: () => "edited@example.com",
        setValue: () => {
          writes += 1;
        },
      }),
    );

    rerender();

    expect(writes).toBe(0);
  });
});
