import { describe, expect, it, vi } from "vitest";
import { promptConditionsToFilters } from "@/utils/ai/split/prompt-to-split";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/llms", () => ({ createGenerateObject: vi.fn() }));

const condition = (fields: Record<string, unknown>) => ({
  kind: "UNREAD" as const,
  optionId: null,
  address: null,
  age: null,
  text: null,
  ...fields,
});

describe("promptConditionsToFilters", () => {
  it("keeps subject text and Cc addresses the model returns", () => {
    expect(
      promptConditionsToFilters(
        [
          condition({ kind: "SUBJECT", text: ' "Weekly report" ' }),
          condition({ kind: "CC", address: "Example.org" }),
          condition({ kind: "CC", address: "lead@example.org" }),
        ],
        [],
      ),
    ).toEqual([
      { kind: "SUBJECT", value: "Weekly report" },
      { kind: "CC", value: "@example.org" },
      { kind: "CC", value: "lead@example.org" },
    ]);
  });

  it("drops a subject or Cc condition with nothing usable in it", () => {
    expect(
      promptConditionsToFilters(
        [
          condition({ kind: "SUBJECT", text: null }),
          condition({ kind: "SUBJECT", text: "   " }),
          condition({ kind: "CC", address: "not an address" }),
        ],
        [],
      ),
    ).toEqual([]);
  });
});
