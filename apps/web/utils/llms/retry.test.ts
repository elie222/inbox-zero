import { describe, it, expect, vi, beforeEach } from "vitest";
import { RetryError } from "ai";
import { sleep } from "@/utils/sleep";
import { extractLLMErrorInfo, withLLMRetry } from "./retry";

vi.mock("@/utils/sleep", () => ({
  sleep: vi.fn().mockResolvedValue(undefined),
}));

function createError(
  message: string,
  props: { status?: number; code?: string } = {},
): Error {
  const error = new Error(message);
  (error as unknown as { cause: typeof props }).cause = props;
  return error;
}

describe("extractLLMErrorInfo", () => {
  describe("rate limit detection", () => {
    it("detects 429 status as rate limit", () => {
      const error = { status: 429, message: "Too many requests" };
      const result = extractLLMErrorInfo(error);

      expect(result.isRateLimit).toBe(true);
      expect(result.retryable).toBe(true);
    });

    it("detects 429 in nested cause", () => {
      const error = { cause: { status: 429, message: "Rate limited" } };
      const result = extractLLMErrorInfo(error);

      expect(result.isRateLimit).toBe(true);
      expect(result.retryable).toBe(true);
    });

    it("detects OpenAI rate_limit_exceeded code", () => {
      const error = { code: "rate_limit_exceeded", message: "Rate limit" };
      const result = extractLLMErrorInfo(error);

      expect(result.isRateLimit).toBe(true);
      expect(result.retryable).toBe(true);
    });

    it("detects Anthropic rate_limit_error code", () => {
      const error = { code: "rate_limit_error", message: "Rate limit" };
      const result = extractLLMErrorInfo(error);

      expect(result.isRateLimit).toBe(true);
      expect(result.retryable).toBe(true);
    });

    it("detects Google RESOURCE_EXHAUSTED code", () => {
      const error = { code: "RESOURCE_EXHAUSTED", message: "Quota exceeded" };
      const result = extractLLMErrorInfo(error);

      expect(result.isRateLimit).toBe(true);
      expect(result.retryable).toBe(true);
    });

    it("detects rate limit in error message", () => {
      const error = { message: "You have hit a rate limit" };
      const result = extractLLMErrorInfo(error);

      expect(result.isRateLimit).toBe(true);
      expect(result.retryable).toBe(true);
    });

    it("detects quota exceeded in error message", () => {
      const error = { message: "Quota exceeded for this API key" };
      const result = extractLLMErrorInfo(error);

      expect(result.isRateLimit).toBe(true);
      expect(result.retryable).toBe(true);
    });

    it("detects too many requests in error message", () => {
      const error = { message: "Too many requests, please slow down" };
      const result = extractLLMErrorInfo(error);

      expect(result.isRateLimit).toBe(true);
      expect(result.retryable).toBe(true);
    });
  });

  describe("server error detection", () => {
    it("detects 500 as server error", () => {
      const error = { status: 500, message: "Internal server error" };
      const result = extractLLMErrorInfo(error);

      expect(result.isRateLimit).toBe(false);
      expect(result.retryable).toBe(true);
    });

    it("detects 502 as server error", () => {
      const error = { status: 502, message: "Bad gateway" };
      const result = extractLLMErrorInfo(error);

      expect(result.retryable).toBe(true);
    });

    it("detects 503 as server error", () => {
      const error = { status: 503, message: "Service unavailable" };
      const result = extractLLMErrorInfo(error);

      expect(result.retryable).toBe(true);
    });

    it("detects 504 as server error", () => {
      const error = { status: 504, message: "Gateway timeout" };
      const result = extractLLMErrorInfo(error);

      expect(result.retryable).toBe(true);
    });

    it.each([408, 409, 507, 529])("detects %i as retryable", (status) => {
      const result = extractLLMErrorInfo({ status, message: "Transient" });

      expect(result.retryable).toBe(true);
    });

    it("detects Anthropic overloaded_error code", () => {
      const result = extractLLMErrorInfo({
        status: 529,
        code: "overloaded_error",
        message: "Overloaded",
      });

      expect(result.retryable).toBe(true);
    });

    it("detects internal error in message", () => {
      const error = { message: "An internal error occurred" };
      const result = extractLLMErrorInfo(error);

      expect(result.retryable).toBe(true);
    });
  });

  describe("non-retryable errors", () => {
    it("does not retry 400 bad request", () => {
      const error = { status: 400, message: "Invalid request" };
      const result = extractLLMErrorInfo(error);

      expect(result.retryable).toBe(false);
    });

    it("does not retry 401 unauthorized", () => {
      const error = { status: 401, message: "Invalid API key" };
      const result = extractLLMErrorInfo(error);

      expect(result.retryable).toBe(false);
    });

    it("does not retry 403 forbidden", () => {
      const error = { status: 403, message: "Access denied" };
      const result = extractLLMErrorInfo(error);

      expect(result.retryable).toBe(false);
    });
  });

  describe("retry-after extraction", () => {
    it("extracts retry-after header in seconds", () => {
      const error = {
        status: 429,
        cause: {
          response: {
            headers: { "retry-after": "30" },
          },
        },
      };
      const result = extractLLMErrorInfo(error);

      expect(result.retryAfterMs).toBe(30_000);
    });

    it("extracts x-ratelimit-reset-requests header", () => {
      const error = {
        status: 429,
        cause: {
          response: {
            headers: { "x-ratelimit-reset-requests": "60" },
          },
        },
      };
      const result = extractLLMErrorInfo(error);

      expect(result.retryAfterMs).toBe(60_000);
    });

    it.each([
      ["120ms", 120],
      ["20ms", 20],
      ["1s", 1000],
      ["6m0s", 360_000],
      ["1m30s", 90_000],
    ])("parses x-ratelimit-reset-requests duration %s as %ims", (header, expectedMs) => {
      const error = {
        status: 429,
        cause: {
          response: {
            headers: { "x-ratelimit-reset-requests": header },
          },
        },
      };
      const result = extractLLMErrorInfo(error);

      // Waits are capped, so long durations report the cap.
      expect(result.retryAfterMs).toBe(Math.min(expectedMs, 60_000));
    });

    it("caps a large retry-after header", () => {
      const error = {
        status: 429,
        cause: {
          response: {
            headers: { "retry-after": "3600" },
          },
        },
      };
      const result = extractLLMErrorInfo(error);

      expect(result.retryAfterMs).toBe(60_000);
    });

    it("does not retry insufficient_quota", () => {
      const error = {
        status: 429,
        code: "insufficient_quota",
        message: "You exceeded your current quota",
      };
      const result = extractLLMErrorInfo(error);

      expect(result.retryable).toBe(false);
      expect(result.isRateLimit).toBe(false);
      expect(result.isInsufficientCredits).toBe(true);
    });

    it("does not retry insufficient_quota with a server-error message", () => {
      const result = extractLLMErrorInfo({
        status: 429,
        code: "insufficient_quota",
        message: "upstream server error",
      });

      expect(result.isInsufficientCredits).toBe(true);
      expect(result.retryable).toBe(false);
    });

    it("does not retry insufficient_quota in the response body", () => {
      const error = {
        statusCode: 429,
        message: "You exceeded your current quota",
        responseBody: JSON.stringify({
          error: { type: "insufficient_quota", code: "insufficient_quota" },
        }),
      };
      const result = extractLLMErrorInfo(error);

      expect(result.retryable).toBe(false);
    });

    it("does not let a wrapper code mask insufficient_quota in the body", () => {
      const error = {
        statusCode: 429,
        code: "some_wrapper_code",
        message: "You exceeded your current quota",
        responseBody: JSON.stringify({
          error: { type: "insufficient_quota" },
        }),
      };
      const result = extractLLMErrorInfo(error);

      expect(result.retryable).toBe(false);
      expect(result.isInsufficientCredits).toBe(true);
    });

    it("extracts retry time from error message", () => {
      const error = {
        status: 429,
        message: "Rate limited. Retry after 45 seconds",
      };
      const result = extractLLMErrorInfo(error);

      expect(result.retryAfterMs).toBe(45_000);
    });

    it("returns undefined retryAfterMs when no retry info", () => {
      const error = { status: 429, message: "Rate limited" };
      const result = extractLLMErrorInfo(error);

      expect(result.retryAfterMs).toBeUndefined();
    });
  });
});

describe("withLLMRetry", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns result on first successful attempt", async () => {
    const fn = vi.fn().mockResolvedValue("success");

    const result = await withLLMRetry(fn, { label: "test" });

    expect(result).toBe("success");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("retries on rate limit error and succeeds", async () => {
    const rateLimitError = createError("Rate limited", { status: 429 });
    const fn = vi
      .fn()
      .mockRejectedValueOnce(rateLimitError)
      .mockResolvedValueOnce("success after retry");

    const result = await withLLMRetry(fn, { label: "test" });

    expect(result).toBe("success after retry");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("retries on server error and succeeds", async () => {
    const serverError = createError("Service unavailable", { status: 503 });
    const fn = vi
      .fn()
      .mockRejectedValueOnce(serverError)
      .mockResolvedValueOnce("success after retry");

    const result = await withLLMRetry(fn, { label: "test" });

    expect(result).toBe("success after retry");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("retries when an SDK retry error wraps a server error", async () => {
    const retryError = new RetryError({
      message: "Failed after multiple attempts",
      reason: "maxRetriesExceeded",
      errors: [
        createError("Provider temporarily unavailable", { status: 503 }),
      ],
    });
    const fn = vi
      .fn()
      .mockRejectedValueOnce(retryError)
      .mockResolvedValueOnce("success after retry");

    const result = await withLLMRetry(fn, { label: "test" });

    expect(result).toBe("success after retry");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("throws immediately on non-retryable errors", async () => {
    const authError = createError("Invalid API key", { status: 401 });
    const fn = vi.fn().mockRejectedValue(authError);

    await expect(withLLMRetry(fn, { label: "test" })).rejects.toBe(authError);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("uses custom maxRetries", async () => {
    const rateLimitError = createError("Rate limited", { status: 429 });
    const fn = vi.fn().mockRejectedValue(rateLimitError);

    await expect(
      withLLMRetry(fn, { label: "test", maxRetries: 1 }),
    ).rejects.toThrow("Rate limited");

    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("does not retry insufficient_quota errors", async () => {
    const quotaError = createError("You exceeded your current quota", {
      status: 429,
      code: "insufficient_quota",
    });
    const fn = vi.fn().mockRejectedValue(quotaError);

    await expect(withLLMRetry(fn, { label: "test" })).rejects.toBe(quotaError);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("does not retry when canRetry vetoes replaying the operation", async () => {
    const serverError = createError("Overloaded", { status: 529 });
    const fn = vi.fn().mockRejectedValue(serverError);

    await expect(
      withLLMRetry(fn, { label: "test", canRetry: () => false }),
    ).rejects.toBe(serverError);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("does not sleep after the final attempt", async () => {
    const rateLimitError = createError("Rate limited", { status: 429 });
    const fn = vi.fn().mockRejectedValue(rateLimitError);

    await expect(
      withLLMRetry(fn, { label: "test", maxRetries: 2 }),
    ).rejects.toThrow("Rate limited");

    expect(fn).toHaveBeenCalledTimes(3);
    // One sleep before each retry, none after the last failure.
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("caps the final jittered delay at 60 seconds", async () => {
    vi.spyOn(Math, "random").mockReturnValue(1);
    const error = new Error("Rate limited") as Error & { cause: unknown };
    error.cause = {
      status: 429,
      response: { headers: { "retry-after": "3600" } },
    };
    const fn = vi
      .fn()
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce("success");

    await withLLMRetry(fn, { label: "test" });

    expect(sleep).toHaveBeenCalledWith(60_000);
    vi.restoreAllMocks();
  });

  it("calls sleep with delay on retry", async () => {
    const rateLimitError = createError("Rate limited", { status: 429 });
    const fn = vi
      .fn()
      .mockRejectedValueOnce(rateLimitError)
      .mockResolvedValueOnce("success");

    await withLLMRetry(fn, { label: "test" });

    expect(sleep).toHaveBeenCalled();
  });
});
