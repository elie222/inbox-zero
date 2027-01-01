import { SignatureError } from "@upstash/qstash";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";

const logger = createTestLogger();

function createRequest(headers?: Record<string, string>) {
  const request = new Request("https://example.com/api/test", {
    method: "POST",
    headers,
  }) as any;
  request.logger = logger;
  return request;
}

async function loadMiddleware({
  qstashToken,
  internalApiKeyValid,
  verifyResponse,
  verifyError,
}: {
  qstashToken?: string;
  internalApiKeyValid: boolean;
  verifyResponse?: Response;
  verifyError?: unknown;
}) {
  vi.resetModules();

  const isValidInternalApiKey = vi.fn(() => internalApiKeyValid);
  const verifySignatureAppRouter = vi.fn((handler: (...args: any[]) => any) => {
    if (verifyError !== undefined) {
      return vi.fn(async () => {
        throw verifyError;
      });
    }
    if (verifyResponse) return vi.fn(() => verifyResponse);
    return handler;
  });

  vi.doMock("@/env", () => ({
    env: {
      QSTASH_TOKEN: qstashToken,
    },
  }));
  vi.doMock("@/utils/internal-api", () => ({
    INTERNAL_API_KEY_HEADER: "x-api-key",
    isValidInternalApiKey,
  }));
  vi.doMock("@upstash/qstash/nextjs", () => ({
    verifySignatureAppRouter,
  }));

  const module = await import("./qstash");

  return {
    withQstashOrInternal: module.withQstashOrInternal,
    isValidInternalApiKey,
    verifySignatureAppRouter,
  };
}

describe("withQstashOrInternal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("uses internal API key when provided even if QStash is configured", async () => {
    const {
      withQstashOrInternal,
      isValidInternalApiKey,
      verifySignatureAppRouter,
    } = await loadMiddleware({
      qstashToken: "qstash-token",
      internalApiKeyValid: true,
    });

    const handler = vi.fn(() => new Response("ok"));
    const wrapped = withQstashOrInternal(handler as any);

    const response = await wrapped(createRequest({ "x-api-key": "secret" }), {
      params: Promise.resolve({}),
    });

    expect(response.status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(isValidInternalApiKey).toHaveBeenCalledTimes(1);
    expect(verifySignatureAppRouter).not.toHaveBeenCalled();
  });

  it("uses QStash signature verification when no internal key is provided", async () => {
    const verifiedResponse = new Response("verified");
    const { withQstashOrInternal, verifySignatureAppRouter } =
      await loadMiddleware({
        qstashToken: "qstash-token",
        internalApiKeyValid: false,
        verifyResponse: verifiedResponse,
      });

    const handler = vi.fn(() => new Response("ok"));
    const wrapped = withQstashOrInternal(handler as any);

    const response = await wrapped(createRequest(), {
      params: Promise.resolve({}),
    });

    expect(response).toBe(verifiedResponse);
    expect(verifySignatureAppRouter).toHaveBeenCalledTimes(1);
    expect(handler).not.toHaveBeenCalled();
  });

  it("returns unauthorized when QStash is disabled and no valid internal key is provided", async () => {
    const { withQstashOrInternal, isValidInternalApiKey } =
      await loadMiddleware({
        qstashToken: undefined,
        internalApiKeyValid: false,
      });

    const handler = vi.fn(() => new Response("ok"));
    const wrapped = withQstashOrInternal(handler as any);

    const response = await wrapped(createRequest(), {
      params: Promise.resolve({}),
    });

    expect(response.status).toBe(401);
    expect(handler).not.toHaveBeenCalled();
    expect(isValidInternalApiKey).toHaveBeenCalledTimes(1);
  });

  it("uses internal API key when QStash is disabled", async () => {
    const { withQstashOrInternal, isValidInternalApiKey } =
      await loadMiddleware({
        qstashToken: undefined,
        internalApiKeyValid: true,
      });

    const handler = vi.fn(() => new Response("ok"));
    const wrapped = withQstashOrInternal(handler as any);

    const response = await wrapped(createRequest({ "x-api-key": "secret" }), {
      params: Promise.resolve({}),
    });

    expect(response.status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(isValidInternalApiKey).toHaveBeenCalledTimes(1);
  });

  it("returns 403 when QStash signature verification throws SignatureError", async () => {
    const { withQstashOrInternal, verifySignatureAppRouter } =
      await loadMiddleware({
        qstashToken: "qstash-token",
        internalApiKeyValid: false,
        verifyError: new SignatureError("signature verification failed"),
      });

    const handler = vi.fn(() => new Response("ok"));
    const wrapped = withQstashOrInternal(handler as any);

    const response = await wrapped(
      createRequest({ "upstash-signature": "invalid" }),
      { params: Promise.resolve({}) },
    );

    expect(response.status).toBe(403);
    expect(await response.text()).toBe("Invalid signature");
    expect(verifySignatureAppRouter).toHaveBeenCalledTimes(1);
    expect(handler).not.toHaveBeenCalled();
  });

  it("rethrows unexpected errors from QStash verification", async () => {
    const boom = new Error("unexpected failure");
    const { withQstashOrInternal } = await loadMiddleware({
      qstashToken: "qstash-token",
      internalApiKeyValid: false,
      verifyError: boom,
    });

    const handler = vi.fn(() => new Response("ok"));
    const wrapped = withQstashOrInternal(handler as any);

    await expect(
      wrapped(createRequest({ "upstash-signature": "sig" }), {
        params: Promise.resolve({}),
      }),
    ).rejects.toThrow("unexpected failure");
  });

  it("rethrows SignatureError thrown by the wrapped handler after verification", async () => {
    const { withQstashOrInternal } = await loadMiddleware({
      qstashToken: "qstash-token",
      internalApiKeyValid: false,
    });

    const handler = vi.fn(async () => {
      throw new SignatureError("downstream signature error");
    });
    const wrapped = withQstashOrInternal(handler as any);

    await expect(
      wrapped(createRequest({ "upstash-signature": "sig" }), {
        params: Promise.resolve({}),
      }),
    ).rejects.toThrow("downstream signature error");
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
