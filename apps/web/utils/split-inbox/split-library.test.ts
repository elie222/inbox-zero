import { describe, expect, it } from "vitest";
import { MailSplitFilterKind, SystemType } from "@/generated/prisma/enums";
import { REMINDER_LABEL } from "@/utils/label";
import {
  availableLibraryFilters,
  createdLabelFilters,
  findLibrarySplit,
  resolveLibraryEntry,
  SPLIT_LIBRARY,
} from "@/utils/split-inbox/split-library";

const otpEntry = SPLIT_LIBRARY.find((entry) => entry.name === "OTP");
const toReplyEntry = SPLIT_LIBRARY.find((entry) => entry.name === "To Reply");

describe("availableLibraryFilters", () => {
  it("hides label-backed splits when the account has no matching label", () => {
    expect(toReplyEntry).toBeDefined();
    expect(
      resolveLibraryEntry(toReplyEntry!, {
        labelsByName: new Map(),
        categoriesByName: new Map(),
      }),
    ).toBeNull();
    expect(
      availableLibraryFilters(toReplyEntry!, {
        labelsByName: new Map(),
        categoriesByName: new Map(),
      }),
    ).toBeNull();
  });

  it("still offers OTP before the label exists so the library can create the rule", () => {
    expect(otpEntry?.createsSystemType).toBe(SystemType.OTP);
    expect(
      resolveLibraryEntry(otpEntry!, {
        labelsByName: new Map(),
        categoriesByName: new Map(),
      }),
    ).toBeNull();
    expect(
      availableLibraryFilters(otpEntry!, {
        labelsByName: new Map(),
        categoriesByName: new Map(),
      }),
    ).toEqual([]);
  });

  it("resolves OTP to the label filter once the label exists", () => {
    expect(otpEntry).toBeDefined();
    expect(
      availableLibraryFilters(otpEntry!, {
        labelsByName: new Map([["otp", "otp-label-id"]]),
        categoriesByName: new Map(),
      }),
    ).toEqual([{ kind: MailSplitFilterKind.LABEL, value: "otp-label-id" }]);
  });
});

describe("Reminders split", () => {
  const remindersEntry = SPLIT_LIBRARY.find(
    (entry) => entry.name === "Reminders",
  );
  const noLabels = {
    labelsByName: new Map<string, string>(),
    categoriesByName: new Map<string, string>(),
  };

  it("is in the library and filters on the Reminder label", () => {
    expect(remindersEntry).toMatchObject({
      category: "General",
      createsLabel: REMINDER_LABEL,
      conditions: [{ kind: "LABEL", labelName: REMINDER_LABEL }],
    });
  });

  it("is offered before any reminder has returned, so the label can be created", () => {
    expect(resolveLibraryEntry(remindersEntry!, noLabels)).toBeNull();
    expect(availableLibraryFilters(remindersEntry!, noLabels)).toEqual([]);
  });

  it("filters on the app's label once it exists", () => {
    expect(
      availableLibraryFilters(remindersEntry!, {
        ...noLabels,
        labelsByName: new Map([
          [REMINDER_LABEL.toLowerCase(), "label-reminder"],
        ]),
      }),
    ).toEqual([{ kind: MailSplitFilterKind.LABEL, value: "label-reminder" }]);
  });

  it("never takes the user's own label called Reminder for it", () => {
    expect(
      availableLibraryFilters(remindersEntry!, {
        ...noLabels,
        labelsByName: new Map([["reminder", "label-own"]]),
      }),
    ).toEqual([]);
  });

  it("builds the split's filter from the newly created label", () => {
    const filters = createdLabelFilters(remindersEntry!, "label-new");
    expect(filters).toEqual([
      { kind: MailSplitFilterKind.LABEL, value: "label-new" },
    ]);
    expect(
      findLibrarySplit(remindersEntry!, filters, [
        { id: "split", name: "Reminders", matchAll: true, filters },
      ])?.id,
    ).toBe("split");
  });
});
