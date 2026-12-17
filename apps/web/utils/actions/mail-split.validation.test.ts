import { describe, expect, it } from "vitest";
import {
  createMailSplitBody,
  updateMailSplitBody,
} from "@/utils/actions/mail-split.validation";

describe("split conjunction validation", () => {
  it.each([
    createMailSplitBody,
    updateMailSplitBody,
  ])("rejects conditions that a flat provider query would silently overwrite", (schema) => {
    for (const kind of ["FROM", "TO", "CC"]) {
      const input = {
        id: "split",
        name: "Addresses",
        matchAll: true,
        filters: [
          { kind, value: "one@example.com" },
          { kind, value: "@two.example.com" },
        ],
      };
      expect(schema.safeParse(input).success).toBe(false);
      expect(schema.safeParse({ ...input, matchAll: false }).success).toBe(
        true,
      );
    }
    const input = {
      id: "split",
      name: "Senders",
      matchAll: true,
      filters: [
        { kind: "FROM", value: "one@example.com" },
        { kind: "FROM", value: "two@example.com" },
      ],
    };
    expect(schema.safeParse(input).success).toBe(false);
    expect(schema.safeParse({ ...input, matchAll: false }).success).toBe(true);
    expect(
      schema.safeParse({
        ...input,
        filters: [input.filters[0], input.filters[0]],
      }).success,
    ).toBe(true);
  });
});

it("accepts a recipient address or @domain and rejects a bare domain", () => {
  const split = (value: string) => ({
    name: "Rakazo",
    filters: [{ kind: "TO", value }],
  });
  expect(createMailSplitBody.safeParse(split("@rakazo.com")).success).toBe(
    true,
  );
  expect(createMailSplitBody.safeParse(split("hello@rakazo.com")).success).toBe(
    true,
  );
  expect(createMailSplitBody.safeParse(split("rakazo.com")).success).toBe(
    false,
  );
});

it("keeps two subjects to match any, since one query holds one subject", () => {
  const input = {
    name: "Billing",
    matchAll: true,
    filters: [
      { kind: "SUBJECT", value: "invoice" },
      { kind: "SUBJECT", value: "receipt" },
    ],
  };
  expect(createMailSplitBody.safeParse(input).success).toBe(false);
  expect(
    createMailSplitBody.safeParse({ ...input, matchAll: false }).success,
  ).toBe(true);
});

it("accepts subject text and rejects quotes, which would end the phrase", () => {
  const split = (value: string) => ({
    name: "Billing",
    filters: [{ kind: "SUBJECT", value }],
  });
  expect(createMailSplitBody.safeParse(split("Your invoice")).success).toBe(
    true,
  );
  expect(createMailSplitBody.safeParse(split('say "hi"')).success).toBe(false);
  expect(createMailSplitBody.safeParse(split("x".repeat(201))).success).toBe(
    false,
  );
});

it("accepts a Cc address or @domain and rejects a bare domain", () => {
  const split = (value: string) => ({
    name: "Copied",
    filters: [{ kind: "CC", value }],
  });
  expect(createMailSplitBody.safeParse(split("@example.org")).success).toBe(
    true,
  );
  expect(createMailSplitBody.safeParse(split("example.org")).success).toBe(
    false,
  );
});

it("defaults Hide when empty off on create and leaves it unchanged on update", () => {
  const created = createMailSplitBody.parse({
    name: "Billing",
    filters: [{ kind: "UNREAD" }],
  });
  expect(created.hideWhenEmpty).toBe(false);
  const updated = updateMailSplitBody.parse({
    id: "split",
    name: "Billing",
    filters: [{ kind: "UNREAD" }],
  });
  expect(updated.hideWhenEmpty).toBeUndefined();
  expect(
    updateMailSplitBody.parse({
      id: "split",
      name: "Billing",
      filters: [{ kind: "UNREAD" }],
      hideWhenEmpty: true,
    }).hideWhenEmpty,
  ).toBe(true);
});
