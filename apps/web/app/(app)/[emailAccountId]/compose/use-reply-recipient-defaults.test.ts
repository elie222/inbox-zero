// @vitest-environment jsdom

import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useReplyRecipientDefaults } from "./use-reply-recipient-defaults";

describe("useReplyRecipientDefaults", () => {
  it("adds Reply all's people to an open reply and keeps the user's edits", () => {
    const values: Partial<Record<"to" | "cc" | "bcc", string>> = {
      to: "anna@example.com",
      cc: "dan@example.com",
    };
    const form = {
      getValues: (field: "to" | "cc" | "bcc") => values[field],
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

  it("keeps a person the user removed out when Reply all is toggled off and on", () => {
    const values: Partial<Record<"to" | "cc" | "bcc", string>> = {
      to: "anna@example.com",
      cc: "",
    };
    const form = {
      getValues: (field: "to" | "cc" | "bcc") => values[field],
      setValue: (field: "to" | "cc", value: string) => {
        values[field] = value;
      },
    };
    const { rerender } = renderHook(
      ({ cc }: { cc: string }) =>
        useReplyRecipientDefaults({ to: "anna@example.com", cc, ...form }),
      { initialProps: { cc: "" } },
    );
    rerender({ cc: "ben@example.com,carl@example.com" });
    expect(values.cc).toBe("ben@example.com,carl@example.com");

    values.cc = "carl@example.com";
    rerender({ cc: "" });
    expect(values.cc).toBe("");
    rerender({ cc: "ben@example.com,carl@example.com" });

    expect(values.cc).toBe("carl@example.com");
  });

  it("brings a removed person back once the user adds them again", () => {
    const values: Partial<Record<"to" | "cc" | "bcc", string>> = {
      to: "anna@example.com",
      cc: "ben@example.com",
    };
    const form = {
      getValues: (field: "to" | "cc" | "bcc") => values[field],
      setValue: (field: "to" | "cc", value: string) => {
        values[field] = value;
      },
    };
    const { rerender } = renderHook(
      ({ cc }: { cc: string }) =>
        useReplyRecipientDefaults({ to: "anna@example.com", cc, ...form }),
      { initialProps: { cc: "ben@example.com" } },
    );
    values.cc = "";
    rerender({ cc: "" });
    values.cc = "Ben <ben@example.com>";
    rerender({ cc: "ben@example.com" });
    rerender({ cc: "" });
    rerender({ cc: "ben@example.com" });

    // Added by hand, so the user's own entry stays rather than the default's.
    expect(values.cc).toBe("Ben <ben@example.com>");
  });

  it("keeps a person the user added by hand when Reply all is toggled on and off", () => {
    const values: Partial<Record<"to" | "cc" | "bcc", string>> = {
      to: "anna@example.com",
      cc: "",
    };
    const form = {
      getValues: (field: "to" | "cc" | "bcc") => values[field],
      setValue: (field: "to" | "cc", value: string) => {
        values[field] = value;
      },
    };
    const { rerender } = renderHook(
      ({ cc }: { cc: string }) =>
        useReplyRecipientDefaults({ to: "anna@example.com", cc, ...form }),
      { initialProps: { cc: "" } },
    );
    values.cc = "ben@example.com";

    rerender({ cc: "ben@example.com,carl@example.com" });
    expect(values.cc).toBe("ben@example.com,carl@example.com");
    rerender({ cc: "" });
    expect(values.cc).toBe("ben@example.com");
    rerender({ cc: "ben@example.com,carl@example.com" });
    rerender({ cc: "" });

    expect(values.cc).toBe("ben@example.com");
  });

  it("drops a hand-added person once the user removes them again", () => {
    const values: Partial<Record<"to" | "cc" | "bcc", string>> = {
      to: "anna@example.com",
      cc: "",
    };
    const form = {
      getValues: (field: "to" | "cc" | "bcc") => values[field],
      setValue: (field: "to" | "cc", value: string) => {
        values[field] = value;
      },
    };
    const { rerender } = renderHook(
      ({ cc }: { cc: string }) =>
        useReplyRecipientDefaults({ to: "anna@example.com", cc, ...form }),
      { initialProps: { cc: "" } },
    );
    values.cc = "ben@example.com";
    rerender({ cc: "ben@example.com" });

    values.cc = "";
    rerender({ cc: "" });
    rerender({ cc: "ben@example.com" });

    expect(values.cc).toBe("");
  });

  it("keeps a Bcc recipient out of Cc when Reply all would add them", () => {
    const values: Partial<Record<"to" | "cc" | "bcc", string>> = {
      to: "anna@example.com",
      cc: "",
      bcc: "ben@example.com",
    };
    const form = {
      getValues: (field: "to" | "cc" | "bcc") => values[field],
      setValue: (field: "to" | "cc", value: string) => {
        values[field] = value;
      },
    };
    const { rerender } = renderHook(
      ({ cc }: { cc: string }) =>
        useReplyRecipientDefaults({ to: "anna@example.com", cc, ...form }),
      { initialProps: { cc: "" } },
    );

    rerender({ cc: "Ben <ben@example.com>,carl@example.com" });

    expect(values).toEqual({
      to: "anna@example.com",
      cc: "carl@example.com",
      bcc: "ben@example.com",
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
