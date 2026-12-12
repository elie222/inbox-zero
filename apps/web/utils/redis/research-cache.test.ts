import { beforeEach, describe, expect, it, vi } from "vitest";
import { getCachedResearch, setCachedResearch } from "./research-cache";

const entries = vi.hoisted(() => new Map<string, string>());
vi.mock("@/env", () => ({
  env: { REDIS_HTTP_URL: "https://example.org", REDIS_HTTP_TOKEN: "test" },
}));
vi.mock("@/utils/redis", () => ({
  redis: {
    get: async (key: string) => entries.get(key) ?? null,
    set: async (key: string, value: string) => entries.set(key, value),
  },
}));

const research = {
  userId: "user-1",
  source: "websearch",
  email: "guest@example.org",
  name: "Guest",
  query: "Recent projects",
} as const;

describe("meeting research cache", () => {
  beforeEach(() => entries.clear());

  it("isolates different questions for the same guest", async () => {
    const other = { ...research, query: "Past roles" };
    await setCachedResearch(research, "Projects");
    expect(await getCachedResearch(other)).toBeNull();
    await setCachedResearch(other, "Roles");
    expect(await getCachedResearch(research)).toBe("Projects");
    expect(await getCachedResearch(other)).toBe("Roles");
  });

  it("normalizes whitespace while keeping users, guests and sources separate", async () => {
    await setCachedResearch(research, "Projects");
    expect(
      await getCachedResearch({
        ...research,
        email: "GUEST@example.org",
        query: " Recent   projects ",
      }),
    ).toBe("Projects");
    expect(
      await getCachedResearch({ ...research, userId: "user-2" }),
    ).toBeNull();
    expect(
      await getCachedResearch({ ...research, email: "another@example.org" }),
    ).toBeNull();
    expect(
      await getCachedResearch({ ...research, source: "perplexity" }),
    ).toBeNull();
    const [key] = entries.keys();
    expect(key).not.toContain(research.query);
    expect(key).not.toContain(research.email);
  });
});
