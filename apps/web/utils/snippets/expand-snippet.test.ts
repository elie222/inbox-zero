import { describe, expect, it } from "vitest";
import {
  expandSnippetContent,
  findUnfilledSnippetVariables,
  formatSnippetDate,
  snippetContentToHtml,
  snippetVariablesFromRecipient,
  snippetVariablesFromSender,
} from "./expand-snippet";

describe("snippetVariablesFromRecipient", () => {
  it("uses the first recipient's display name and email", () => {
    expect(
      snippetVariablesFromRecipient(
        "Alex Rivera <alex@example.com>, Sam Lee <sam@example.com>",
      ),
    ).toEqual({
      email: "alex@example.com",
      firstName: "Alex",
      lastName: "Rivera",
      name: "Alex Rivera",
    });
  });

  it("falls back to the local-part when only an address is present", () => {
    expect(snippetVariablesFromRecipient("alex@example.com")).toEqual({
      email: "alex@example.com",
      firstName: "alex",
    });
  });

  it("has no last name for a one-word display name", () => {
    expect(snippetVariablesFromRecipient("Alex <alex@example.com>")).toEqual({
      email: "alex@example.com",
      firstName: "Alex",
      name: "Alex",
    });
  });

  it("returns nothing when no recipient is present", () => {
    expect(snippetVariablesFromRecipient("")).toEqual({});
    expect(snippetVariablesFromRecipient()).toEqual({});
  });
});

describe("snippetVariablesFromSender", () => {
  it("takes the first word of the account name", () => {
    expect(snippetVariablesFromSender("Jordan Example")).toEqual({
      myFirstName: "Jordan",
    });
    expect(snippetVariablesFromSender(" ")).toEqual({});
    expect(snippetVariablesFromSender(null)).toEqual({});
    expect(snippetVariablesFromSender("me@example.com")).toEqual({});
  });
});

describe("formatSnippetDate", () => {
  it("writes the date out in the given language", () => {
    const date = new Date(2026, 11, 17, 12);
    expect(formatSnippetDate(date, "en-US")).toBe("December 17, 2026");
    expect(formatSnippetDate(date, "de-DE")).toBe("17. Dezember 2026");
  });
});

describe("expandSnippetContent", () => {
  it("replaces every built-in variable", () => {
    expect(
      expandSnippetContent(
        "Hi {first_name} {last_name} ({full_name}, {email}). {my_first_name}, {date}.",
        {
          date: "December 17, 2026",
          email: "alex@example.com",
          firstName: "Alex",
          lastName: "Rivera",
          myFirstName: "Jordan",
          name: "Alex Rivera",
        },
      ),
    ).toBe(
      "Hi Alex Rivera (Alex Rivera, alex@example.com). Jordan, December 17, 2026.",
    );
  });

  it("keeps {name} working as the full name", () => {
    expect(expandSnippetContent("Dear {name}", { name: "Alex Rivera" })).toBe(
      "Dear Alex Rivera",
    );
  });

  it("fills custom variables from the typed values, case-insensitively", () => {
    expect(
      expandSnippetContent(
        "About {Topic} on {meeting day}.",
        {},
        { topic: "the launch", "meeting day": "Friday" },
      ),
    ).toBe("About the launch on Friday.");
  });

  it("leaves unknown or empty placeholders in place", () => {
    expect(
      expandSnippetContent("Hi {first_name}, {topic}.", {
        firstName: "Alex",
      }),
    ).toBe("Hi Alex, {topic}.");
    expect(expandSnippetContent("Hi {first_name}.", {})).toBe(
      "Hi {first_name}.",
    );
  });

  it("leaves code and JSON braces alone", () => {
    expect(expandSnippetContent('{"a": 1} { b } {1x}', {}, { b: "x" })).toBe(
      '{"a": 1} { b } {1x}',
    );
  });
});

describe("findUnfilledSnippetVariables", () => {
  it("lists custom variables and built-ins without a value, once each", () => {
    expect(
      findUnfilledSnippetVariables(
        ["Hi {first_name}, about {Topic} and {topic}. {my_first_name}", null],
        { firstName: "Alex" },
      ),
    ).toEqual(["Topic", "my_first_name"]);
  });

  it("looks at the subject as well as the body", () => {
    expect(findUnfilledSnippetVariables(["Body", "Re: {project}"], {})).toEqual(
      ["project"],
    );
  });

  it("returns nothing when every variable has a value", () => {
    expect(
      findUnfilledSnippetVariables(["Hi {first_name} on {date}"], {
        date: "today",
        firstName: "Alex",
      }),
    ).toEqual([]);
  });
});

describe("snippetContentToHtml", () => {
  it("turns paragraphs into escaped HTML after expanding placeholders", () => {
    expect(
      snippetContentToHtml("Hi {first_name},\n\nSee you <soon>.", {
        firstName: "Alex",
      }),
    ).toBe("<p>Hi Alex,</p><p>See you &lt;soon&gt;.</p>");
  });
});
