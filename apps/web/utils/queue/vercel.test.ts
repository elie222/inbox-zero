import { afterEach, describe, expect, it, vi } from "vitest";
import { vercelQueueRoute } from "./vercel";

describe("vercelQueueRoute", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("does not run the queue handler outside Vercel", async () => {
    vi.stubEnv("VERCEL", "");
    const queueHandler = vi.fn(async () => new Response("ok"));

    const response = await vercelQueueRoute(queueHandler)(
      new Request("https://example.com/api/x/queue", { method: "POST" }),
    );

    expect(response.status).toBe(404);
    expect(queueHandler).not.toHaveBeenCalled();
  });

  it("runs the queue handler on Vercel", async () => {
    vi.stubEnv("VERCEL", "1");
    const queueHandler = vi.fn(async () => new Response("ok"));

    const response = await vercelQueueRoute(queueHandler)(
      new Request("https://example.com/api/x/queue", { method: "POST" }),
    );

    expect(response.status).toBe(200);
    expect(queueHandler).toHaveBeenCalledOnce();
  });
});
