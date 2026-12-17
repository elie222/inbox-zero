// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  collectCycleItems,
  DEFAULT_REMINDER_HOUR,
  findDatesInText,
  getDateParsers,
  getFocusedMessageElement,
  ReaderLinkCycle,
} from "./reader-link-cycle";

const reference = new Date(2026, 11, 15, 10, 0, 0);

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

function mockBrowserLanguages(languages: string[]) {
  vi.spyOn(window.navigator, "languages", "get").mockReturnValue(languages);
  vi.spyOn(window.navigator, "language", "get").mockReturnValue(
    languages[0] ?? "",
  );
}

function renderReader(html: string) {
  const reader = document.createElement("div");
  reader.setAttribute("data-mail-reader", "");
  reader.innerHTML = html;
  document.body.append(reader);
  return reader;
}

describe("findDatesInText", () => {
  it("finds dates and times with their position", () => {
    const text = "Can we meet next Tuesday at 3pm? The deadline is Dec 20.";
    const dates = findDatesInText(text, reference);
    expect(dates.map((date) => date.text)).toEqual([
      "next Tuesday at 3pm",
      "Dec 20",
    ]);
    expect(text.slice(dates[0].index)).toMatch(/^next Tuesday/);
    expect(dates[0].hasTime).toBe(true);
    expect(dates[0].date.getHours()).toBe(15);
  });

  it("puts a date without a time in the morning", () => {
    const [date] = findDatesInText("See you tomorrow", reference);
    expect(date.hasTime).toBe(false);
    expect(date.date.getDate()).toBe(16);
    expect(date.date.getHours()).toBe(DEFAULT_REMINDER_HOUR);
  });

  it("ignores version numbers, plain numbers and phone numbers", () => {
    expect(
      findDatesInText(
        "Version 2.3 shipped to 100 users, call 555-1234",
        reference,
      ),
    ).toEqual([]);
    expect(
      findDatesInText(
        "Update to 2.10.1 or 10.0.19045, ping 192.168.1.1, order 12345, call 0151 2345 6789, steps 1-2-3",
        reference,
        getDateParsers(["de-DE", "en-US"]),
      ),
    ).toEqual([]);
  });

  it("keeps numeric dates written out in full", () => {
    const dates = findDatesInText(
      "Due 12/20/2026, signed 2026-12-18, paid 17.12.2026, not 10/12 or 12/2026",
      reference,
    );
    expect(dates.map((date) => date.text)).toEqual([
      "12/20/2026",
      "2026-12-18",
      "17.12.2026",
    ]);
    expect(dates[0].date.getMonth()).toBe(11);
    expect(dates[0].date.getDate()).toBe(20);
    expect(dates[2].date.getDate()).toBe(17);
  });

  it("reads an ambiguous numeric date in the preferred language's order", () => {
    const [german] = findDatesInText(
      "Am 1.2.2027",
      reference,
      getDateParsers(["de-DE", "en-US"]),
    );
    expect(german.date.getMonth()).toBe(1);
    expect(german.date.getDate()).toBe(1);
    const [american] = findDatesInText(
      "On 1.2.2027",
      reference,
      getDateParsers(["en-US", "de-DE"]),
    );
    expect(american.date.getMonth()).toBe(0);
    expect(american.date.getDate()).toBe(2);
  });

  it("prefers the longer reading when languages overlap", () => {
    const [date] = findDatesInText(
      "Bitte bis 19.12.2026 um 10 Uhr",
      reference,
      getDateParsers(["en-US", "de-DE"]),
    );
    expect(date.text).toBe("19.12.2026 um 10 Uhr");
    expect(date.hasTime).toBe(true);
    expect(date.date.getHours()).toBe(10);
  });

  it("reads the browser's language as well as English", () => {
    const dates = findDatesInText(
      "Treffen wir uns am Montag um 14 Uhr?",
      reference,
      getDateParsers("de-DE"),
    );
    expect(dates).toHaveLength(1);
    expect(dates[0].date.getHours()).toBe(14);
  });
});

describe("collectCycleItems", () => {
  it("lists safe links and dates in reading order, skipping quotes", () => {
    const reader = renderReader(`
      <pre>Call tomorrow at 3pm, agenda at <a href="https://example.com/agenda">the agenda</a>.
Bad <a href="javascript:alert(1)">link</a>. Due Dec 20.<blockquote>Old note from Dec 1 <a href="https://example.com/old">old</a></blockquote></pre>`);
    const items = collectCycleItems(
      [...reader.querySelectorAll("pre")],
      reference,
    );
    expect(
      items.map((item) => (item.kind === "link" ? item.url : item.text)),
    ).toEqual(["tomorrow at 3pm", "https://example.com/agenda", "Dec 20"]);
  });

  it("reads message bodies inside their frames", () => {
    const reader = renderReader(
      `<ul><li data-thread-message-id="m1" data-selected="true"><iframe title="body"></iframe></li></ul>`,
    );
    const frame = reader.querySelector("iframe");
    const frameBody = frame?.contentDocument?.body;
    if (!frameBody) throw new Error("jsdom frame has no document");
    frameBody.innerHTML =
      '<p>Lunch on Friday? Menu: <a href="https://example.com/menu">menu</a></p>';

    const cycle = new ReaderLinkCycle();
    const first = cycle.move(reader, 1, { referenceDate: reference });
    expect(first?.kind).toBe("date");
    expect(
      frameBody.querySelector("[data-reader-cycle-active]")?.textContent,
    ).toBe("on Friday");
    const second = cycle.move(reader, 1, { referenceDate: reference });
    expect(second).toMatchObject({
      kind: "link",
      url: "https://example.com/menu",
    });
    expect(
      frameBody.querySelectorAll("[data-reader-cycle-active]"),
    ).toHaveLength(1);
  });
});

describe("ReaderLinkCycle", () => {
  it("cycles forward and back and wraps around", () => {
    const reader = renderReader(`
      <ul>
        <li data-thread-message-id="m1"><pre>Old message on Monday</pre></li>
        <li data-thread-message-id="m2" data-selected="true"><pre>Docs <a href="https://example.com/a">a</a> and <a href="https://example.com/b">b</a></pre></li>
      </ul>`);
    const cycle = new ReaderLinkCycle();
    const urls = () => {
      const item = cycle.current();
      return item?.kind === "link" ? item.url : item?.text;
    };

    cycle.move(reader, 1, { referenceDate: reference });
    expect(urls()).toBe("https://example.com/a");
    cycle.move(reader, 1, { referenceDate: reference });
    expect(urls()).toBe("https://example.com/b");
    cycle.move(reader, 1, { referenceDate: reference });
    expect(urls()).toBe("https://example.com/a");
    cycle.move(reader, -1, { referenceDate: reference });
    expect(urls()).toBe("https://example.com/b");
  });

  it("restores the message exactly when the highlight is cleared", () => {
    const reader = renderReader(
      `<ul><li data-thread-message-id="m1" data-selected="true"><pre>Ship it by Dec 20 please</pre></li></ul>`,
    );
    const before = reader.innerHTML;
    const cycle = new ReaderLinkCycle();

    cycle.move(reader, 1, { referenceDate: reference });
    expect(
      reader.querySelector("[data-reader-cycle-active]")?.textContent,
    ).toBe("Dec 20");
    cycle.clear();

    expect(reader.innerHTML).toBe(before);
    expect(cycle.current()).toBeNull();
  });

  it("starts from the last item when cycling backwards", () => {
    const reader = renderReader(
      `<ul><li data-thread-message-id="m1" data-selected="true"><pre><a href="https://example.com/1">1</a> <a href="https://example.com/2">2</a></pre></li></ul>`,
    );
    const item = new ReaderLinkCycle().move(reader, -1, {
      referenceDate: reference,
    });
    expect(item).toMatchObject({ url: "https://example.com/2" });
  });

  it("finds nothing in a message without links or dates", () => {
    const reader = renderReader(
      `<ul><li data-thread-message-id="m1" data-selected="true"><pre>Thanks!</pre></li></ul>`,
    );
    expect(new ReaderLinkCycle().move(reader, 1)).toBeNull();
  });
});

describe("getDateParsers", () => {
  it("keeps the user's order and always includes English once", () => {
    const parsers = getDateParsers(["de-DE", "de-AT", "en-GB", "xx"]);
    expect(parsers).toHaveLength(2);
    expect(getDateParsers()).toHaveLength(1);
    expect(getDateParsers("fr-FR")).toHaveLength(2);
  });
});

describe("the browser's language", () => {
  it("finds German dates in a message without being given parsers", () => {
    mockBrowserLanguages(["de-DE"]);
    const reader = renderReader(
      `<ul><li data-thread-message-id="m1" data-selected="true"><pre>Passt es morgen um 10 Uhr? Sonst am 19.12.2026.</pre></li></ul>`,
    );
    const cycle = new ReaderLinkCycle();

    const first = cycle.move(reader, 1, { referenceDate: reference });
    expect(first).toMatchObject({ kind: "date", text: "morgen um 10 Uhr" });
    if (first?.kind !== "date") throw new Error("expected a date");
    expect(first.date.getDate()).toBe(16);
    expect(first.date.getHours()).toBe(10);
    const second = cycle.move(reader, 1, { referenceDate: reference });
    expect(second).toMatchObject({ kind: "date", text: "19.12.2026" });
  });

  it("parses other languages without the English and German word check", () => {
    mockBrowserLanguages(["fr-FR"]);
    const dates = findDatesInText("On se voit demain ?", reference);
    expect(dates).toHaveLength(1);
    expect(dates[0].date.getDate()).toBe(16);
  });
});

describe("getFocusedMessageElement", () => {
  it("falls back to the newest message with a body", () => {
    const reader = renderReader(`
      <ul>
        <li data-thread-message-id="m1"><pre>First</pre></li>
        <li data-thread-message-id="m2"><pre>Second</pre></li>
        <li data-thread-message-id="m3">Collapsed</li>
      </ul>`);
    expect(getFocusedMessageElement(reader)?.dataset.threadMessageId).toBe(
      "m2",
    );
  });
});
