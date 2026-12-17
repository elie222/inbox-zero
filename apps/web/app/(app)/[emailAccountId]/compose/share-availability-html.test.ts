import { describe, expect, it } from "vitest";
import {
  buildAvailabilityHtml,
  dateKeyToLocalDate,
  rangeKey,
} from "./share-availability-html";

const note = (zone: string) => `Times are in ${zone}.`;

describe("buildAvailabilityHtml", () => {
  it("writes the picked times per day, the zone and the links", () => {
    const html = buildAvailabilityHtml({
      ranges: [
        { start: "2026-12-18T08:00:00.000Z", end: "2026-12-18T09:00:00.000Z" },
        { start: "2026-12-21T09:15:00.000Z", end: "2026-12-21T10:00:00.000Z" },
      ],
      links: [
        { title: "Intro <call>", url: "https://mail.example.com/book/intro" },
      ],
      timeZone: "Europe/Berlin",
      locale: "en-GB",
      timeZoneNote: note,
    });

    expect(html).toBe(
      "<div>Fri 18 Dec: 9:00 – 10:00</div>" +
        "<div>Mon 21 Dec: 10:15 – 11:00</div>" +
        "<div>Times are in Central European Standard Time (Europe/Berlin).</div>" +
        "<div><br></div>" +
        '<div>Intro &lt;call&gt;: <a href="https://mail.example.com/book/intro">https://mail.example.com/book/intro</a></div>',
    );
  });

  it("inserts a booking link alone and refuses non-web links", () => {
    expect(
      buildAvailabilityHtml({
        ranges: [],
        links: [
          { title: "Book", url: "https://booking.example.org/me" },
          { title: "Bad", url: "javascript:alert(1)" },
        ],
        timeZone: "UTC",
        timeZoneNote: note,
      }),
    ).toBe(
      '<div>Book: <a href="https://booking.example.org/me">https://booking.example.org/me</a></div>',
    );
  });
});

describe("helpers", () => {
  it("keys ranges and reads date keys as local dates", () => {
    expect(rangeKey({ start: "a", end: "b" })).toBe("a/b");
    expect(dateKeyToLocalDate("2026-12-18")).toEqual(new Date(2026, 11, 18));
  });
});
