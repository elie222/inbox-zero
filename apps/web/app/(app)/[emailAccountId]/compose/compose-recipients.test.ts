import { describe, expect, it } from "vitest";
import {
  findUnfinishedRecipientField,
  moveRecipientsToBcc,
  rebaseRecipients,
  resolveComposeRecipientFields,
  resolveComposeRecipients,
  resolveRecipientSelection,
} from "./compose-recipients";

describe("resolveRecipientSelection", () => {
  it("commits the selected recipients", () => {
    expect(
      resolveRecipientSelection(["first@example.com", "second@example.com"]),
    ).toBe("first@example.com,second@example.com");
  });

  it("clears the selection when the sole recipient is deselected", () => {
    expect(resolveRecipientSelection([])).toBe("");
  });

  it("ignores a selection ending in an incomplete search query", () => {
    expect(
      resolveRecipientSelection(["first@example.com", "second@"]),
    ).toBeNull();
  });
});

describe("resolveComposeRecipients", () => {
  it("commits a valid recipient that is still in the contact search input", () => {
    expect(
      resolveComposeRecipients({
        selectedRecipients: undefined,
        pendingRecipient: "recipient@example.com",
      }),
    ).toBe("recipient@example.com");
  });

  it("appends the pending recipient to committed recipients", () => {
    expect(
      resolveComposeRecipients({
        selectedRecipients: "first@example.com",
        pendingRecipient: " second@example.com ",
      }),
    ).toBe("first@example.com,second@example.com");
  });

  it("does not re-add a recipient already present with a display name", () => {
    expect(
      resolveComposeRecipients({
        selectedRecipients: '"Doe, John" <john@example.com>',
        pendingRecipient: "John@example.com",
      }),
    ).toBe('"Doe, John" <john@example.com>');
  });

  it("preserves pasted comma-separated recipients and quoted display names", () => {
    expect(
      resolveComposeRecipients({
        selectedRecipients: "first@example.com",
        pendingRecipient:
          '"Doe, Jane" <jane@example.com>, second@example.com, FIRST@example.com',
      }),
    ).toBe(
      'first@example.com,"Doe, Jane" <jane@example.com>,second@example.com',
    );
  });

  it("does not partially commit a pasted list containing unfinished search text", () => {
    expect(
      resolveComposeRecipients({
        selectedRecipients: "first@example.com",
        pendingRecipient: "second@example.com, unfinished",
      }),
    ).toBe("first@example.com");
  });

  it("does not send incomplete contact search text", () => {
    expect(
      resolveComposeRecipients({
        selectedRecipients: "first@example.com",
        pendingRecipient: "second@",
      }),
    ).toBe("first@example.com");
  });

  it("commits pending contact entries from every recipient field", () => {
    expect(
      resolveComposeRecipientFields({
        selectedRecipients: {
          to: "to@example.com",
          cc: "first-cc@example.com",
          bcc: undefined,
        },
        pendingRecipients: {
          to: "",
          cc: "second-cc@example.com",
          bcc: "bcc@example.com",
        },
      }),
    ).toEqual({
      to: "to@example.com",
      cc: "first-cc@example.com,second-cc@example.com",
      bcc: "bcc@example.com",
    });
  });
});

describe("rebaseRecipients", () => {
  it("adds the people Reply all brings in to an open reply", () => {
    expect(
      rebaseRecipients({
        current: "",
        previousDefault: "",
        nextDefault: "Ben <ben@example.com>,cara@example.com",
      }),
    ).toBe("Ben <ben@example.com>,cara@example.com");
  });

  it("keeps people the user added and drops only those Reply all brought", () => {
    expect(
      rebaseRecipients({
        current: "ben@example.com,dan@example.com",
        previousDefault: "ben@example.com,cara@example.com",
        nextDefault: "",
      }),
    ).toBe("dan@example.com");
  });

  it("does not bring back someone the user removed by hand", () => {
    expect(
      rebaseRecipients({
        current: "dan@example.com",
        previousDefault: "ben@example.com",
        nextDefault: "Ben <BEN@example.com>,cara@example.com",
      }),
    ).toBe("dan@example.com,cara@example.com");
  });

  it("does not copy someone the user put in Bcc into a visible field", () => {
    expect(
      rebaseRecipients({
        current: "",
        previousDefault: "",
        nextDefault: "ben@example.com,cara@example.com",
        blindCopied: new Set(["ben@example.com"]),
      }),
    ).toBe("cara@example.com");
  });

  it("keeps someone the user added by hand when the default drops them", () => {
    expect(
      rebaseRecipients({
        current: "ben@example.com,cara@example.com",
        previousDefault: "ben@example.com,cara@example.com",
        nextDefault: "",
        addedByUser: new Set(["ben@example.com"]),
      }),
    ).toBe("ben@example.com");
  });
});

describe("findUnfinishedRecipientField", () => {
  it("names a field whose typed text holds a valid and an unfinished address", () => {
    expect(
      findUnfinishedRecipientField({
        to: "",
        cc: "second@example.com, unfinished",
        bcc: "",
      }),
    ).toBe("cc");
  });

  it("lets complete or empty typed text through", () => {
    expect(
      findUnfinishedRecipientField({
        to: "first@example.com",
        cc: "  ",
        bcc: "",
      }),
    ).toBeUndefined();
  });
});

describe("moveRecipientsToBcc", () => {
  it("moves To to Bcc and promotes Cc to To", () => {
    expect(
      moveRecipientsToBcc({
        to: "intro@example.com",
        cc: "ben@example.com,cara@example.com",
        bcc: "",
      }),
    ).toEqual({
      to: "ben@example.com,cara@example.com",
      cc: "",
      bcc: "intro@example.com",
    });
  });

  it("leaves someone who was in both To and Cc only in Bcc", () => {
    expect(
      moveRecipientsToBcc({
        to: "Intro <intro@example.com>",
        cc: "INTRO@example.com,ben@example.com",
        bcc: "",
      }),
    ).toEqual({
      to: "ben@example.com",
      cc: "",
      bcc: "Intro <intro@example.com>",
    });
  });

  it("does not move someone already in Bcc up to To", () => {
    expect(
      moveRecipientsToBcc({
        to: "intro@example.com",
        cc: "ben@example.com,secret@example.com",
        bcc: "secret@example.com",
      }),
    ).toEqual({
      to: "ben@example.com",
      cc: "",
      bcc: "secret@example.com,intro@example.com",
    });
  });
});
