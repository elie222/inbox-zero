import { describe, expect, it } from "vitest";
import {
  DEFAULT_INSTANT_INTRO_TEXT,
  instantIntroHtml,
  messageStartsWithIntro,
  normalizeInstantIntroText,
  planInstantIntro,
  reconcileInstantIntro,
  renderInstantIntro,
  resolveInstantIntroText,
  syncInstantIntroAfterEdit,
  undoInstantIntro,
} from "./instant-intro";

describe("renderInstantIntro", () => {
  it("thanks the introducer by first name with the default text", () => {
    expect(renderInstantIntro(null, "Alex Rivera <alex@example.com>")).toBe(
      "Thanks Alex (moved to bcc)",
    );
  });

  it("names every introducer", () => {
    expect(
      renderInstantIntro(
        undefined,
        "Alex Rivera <alex@example.com>, Sam Lee <sam@example.com>, Kim <kim@example.com>",
      ),
    ).toBe("Thanks Alex, Sam and Kim (moved to bcc)");
  });

  it("uses the account's own wording and variables", () => {
    expect(
      renderInstantIntro(
        "Thank you {full_name} for the intro! Moving you to Bcc.",
        '"Rivera, Alex" <alex@example.com>',
      ),
    ).toBe("Thank you Rivera, Alex for the intro! Moving you to Bcc.");
  });

  it("drops a variable it has no value for", () => {
    expect(renderInstantIntro("Thanks {first_name} {last_name}!", "")).toBe(
      "Thanks!",
    );
  });
});

describe("normalizeInstantIntroText", () => {
  it("stores nothing for empty text or the default", () => {
    expect(normalizeInstantIntroText("  ")).toBeNull();
    expect(normalizeInstantIntroText(null)).toBeNull();
    expect(normalizeInstantIntroText(DEFAULT_INSTANT_INTRO_TEXT)).toBeNull();
    expect(normalizeInstantIntroText(" Cheers {first_name} ")).toBe(
      "Cheers {first_name}",
    );
  });

  it("falls back to the default when nothing is stored", () => {
    expect(resolveInstantIntroText(null)).toBe(DEFAULT_INSTANT_INTRO_TEXT);
    expect(resolveInstantIntroText("Cheers")).toBe("Cheers");
  });
});

describe("messageStartsWithIntro", () => {
  const line = "Thanks Alex & co (moved to bcc)";

  it("finds the line at the top of the message", () => {
    expect(
      messageStartsWithIntro(`${instantIntroHtml(line)}<div>Hello</div>`, line),
    ).toBe(true);
  });

  it("is false once the line is gone or moved down", () => {
    expect(messageStartsWithIntro("<div>Hello</div>", line)).toBe(false);
    expect(
      messageStartsWithIntro(`<div>Hello</div>${instantIntroHtml(line)}`, line),
    ).toBe(false);
  });
});

describe("planInstantIntro", () => {
  const recipients = {
    to: "Alex Rivera <alex@example.com>",
    cc: "sam@example.com, kim@example.com",
    bcc: "archive@example.com",
  };

  it("moves the introducer to Bcc and the people introduced to To", () => {
    expect(planInstantIntro(recipients, null)).toEqual({
      line: "Thanks Alex (moved to bcc)",
      before: recipients,
      after: {
        to: "sam@example.com,kim@example.com",
        cc: "",
        bcc: "archive@example.com,Alex Rivera <alex@example.com>",
      },
      applied: true,
    });
  });

  it("keeps an introducer who was also in Cc out of To", () => {
    expect(
      planInstantIntro(
        {
          to: "Alex Rivera <alex@example.com>",
          cc: "ALEX@example.com, sam@example.com",
          bcc: "",
        },
        null,
      )?.after,
    ).toEqual({
      to: "sam@example.com",
      cc: "",
      bcc: "Alex Rivera <alex@example.com>",
    });
  });

  it("does not move someone already in Bcc up to To", () => {
    expect(
      planInstantIntro(
        {
          to: "alex@example.com",
          cc: "sam@example.com, archive@example.com",
          bcc: "archive@example.com",
        },
        null,
      )?.after,
    ).toEqual({
      to: "sam@example.com",
      cc: "",
      bcc: "archive@example.com,alex@example.com",
    });
  });

  it("does nothing without anyone in To", () => {
    expect(
      planInstantIntro({ to: " ", cc: "a@example.com", bcc: "" }, null),
    ).toBeNull();
  });
});

describe("reconcileInstantIntro", () => {
  const change = planInstantIntro(
    { to: "alex@example.com", cc: "sam@example.com", bcc: "" },
    null,
  )!;
  const withLine = `${instantIntroHtml(change.line)}<div>Hello</div>`;

  it("puts the recipients back when undo removes the line", () => {
    const undone = reconcileInstantIntro(change, {
      html: "<div>Hello</div>",
      current: change.after,
    });
    expect(undone.recipients).toEqual(change.before);
    expect(undone.change.applied).toBe(false);

    const redone = reconcileInstantIntro(undone.change, {
      html: withLine,
      current: change.before,
    });
    expect(redone.recipients).toEqual(change.after);
    expect(redone.change.applied).toBe(true);
  });

  it("leaves recipients the user changed by hand", () => {
    const undone = reconcileInstantIntro(change, {
      html: "<div>Hello</div>",
      current: { ...change.after, to: "other@example.com" },
    });
    expect(undone.recipients).toBeUndefined();
    expect(undone.change.applied).toBe(false);
  });

  it("changes nothing while the line stays", () => {
    expect(
      reconcileInstantIntro(change, { html: withLine, current: change.after }),
    ).toEqual({ change });
  });
});

describe("Instant Intro across later edits", () => {
  const change = planInstantIntro(
    { to: "Alex Rivera <alex@example.com>", cc: "sam@example.com", bcc: "" },
    null,
  )!;
  const withLine = `${instantIntroHtml(change.line)}<div>Hello</div>`;

  it("keeps the recipients when the line was removed by hand and another edit is undone", () => {
    // The user deletes the line, types a reply, then undoes one word.
    const edited = syncInstantIntroAfterEdit(change, "<div>Hello there</div>");
    expect(edited.applied).toBe(false);
    const undone = reconcileInstantIntro(edited, {
      html: "<div>Hello</div>",
      current: change.after,
    });
    expect(undone.recipients).toBeUndefined();
    expect(undone.change.applied).toBe(false);
  });

  it("keeps the recipients when the line was reworded and another edit is undone", () => {
    const edited = syncInstantIntroAfterEdit(
      change,
      "<div>Thanks Alex! (moved to bcc)</div>",
    );
    const undone = reconcileInstantIntro(edited, {
      html: "<div>Thanks Alex! (moved to bcc)</div><div>Hi</div>",
      current: change.after,
    });
    expect(undone.recipients).toBeUndefined();
  });

  it("moves the recipients back only once undo steps past Instant Intro itself", () => {
    const deleted = syncInstantIntroAfterEdit(change, "<div>Hello</div>");
    // Undoing the deletion brings the line back; nobody moves.
    const restored = reconcileInstantIntro(deleted, {
      html: withLine,
      current: change.after,
    });
    expect(restored.recipients).toBeUndefined();
    expect(restored.change.applied).toBe(true);
    // The next undo removes the line Instant Intro added.
    const beforeIntro = reconcileInstantIntro(restored.change, {
      html: "<div>Hello</div>",
      current: change.after,
    });
    expect(beforeIntro.recipients).toEqual(change.before);
  });

  it("changes nothing while typing below the line", () => {
    expect(
      syncInstantIntroAfterEdit(change, instantIntroHtml(change.line)),
    ).toBe(change);
  });
});

describe("undoInstantIntro", () => {
  const change = planInstantIntro(
    { to: "alex@example.com", cc: "sam@example.com", bcc: "" },
    null,
  )!;

  it("puts the recipients back", () => {
    expect(undoInstantIntro(change, change.after)).toEqual({
      change: { ...change, applied: false },
      recipients: change.before,
    });
  });

  it("leaves recipients the user changed by hand", () => {
    const result = undoInstantIntro(change, {
      ...change.after,
      cc: "kim@example.com",
    });
    expect(result?.recipients).toBeUndefined();
    expect(result?.change.applied).toBe(false);
  });

  it("does nothing once already undone", () => {
    expect(
      undoInstantIntro({ ...change, applied: false }, change.after),
    ).toBeNull();
  });
});
