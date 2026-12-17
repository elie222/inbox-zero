import "server-only";

import { RetryError } from "ai";
import pRetry from "p-retry";
import { createScopedLogger } from "@/utils/logger";
import { sleep } from "@/utils/sleep";

const logger = createScopedLogger("llms");

const MAX_RETRIES = 2;
// Matches the existing cap on exponential backoff delays below. A provider
// asking for a longer wait means the fallback model should be tried sooner
// rather than holding this request open.
const MAX_RETRY_DELAY_MS = 60_000;

/**
 * General-purpose retry utility with custom retry condition.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  {
    retryIf,
    maxRetries,
    delayMs,
  }: {
    retryIf: (error: unknown) => boolean;
    maxRetries: number;
    delayMs: number;
  },
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;

      if (retryIf(error) && attempt < maxRetries) {
        logger.warn("Operation failed. Retrying...", {
          attempt,
          maxRetries,
          error,
        });
        await sleep(delayMs);
        continue;
      }

      throw error;
    }
  }

  throw lastError;
}

/**
 * Checks if an error is a transient network error that should be retried.
 * The AI SDK incorrectly marks these as non-retryable when they occur during
 * response body parsing (after HTTP 200).
 */
export function isTransientNetworkError(error: unknown): boolean {
  // JSON.stringify doesn't capture Error's non-enumerable properties (message, name),
  // so we need to extract text from Error objects explicitly
  let errorText: string;
  if (typeof error === "string") {
    errorText = error;
  } else if (error instanceof Error) {
    errorText = `${error.name}: ${error.message} ${String((error as NodeJS.ErrnoException).code ?? "")}`;
    // Check nested cause chain (AI SDK error structure)
    if (error.cause) {
      const cause = error.cause as {
        message?: string;
        code?: string;
        cause?: { code?: string };
      };
      if (cause.message) errorText += ` ${cause.message}`;
      if (cause.code) errorText += ` ${cause.code}`;
      if (cause.cause?.code) errorText += ` ${cause.cause.code}`;
    }
  } else {
    try {
      errorText = JSON.stringify(error);
    } catch {
      errorText = String(error);
    }
  }

  // UND_ERR_CONNECT_TIMEOUT is what undici raises when the connection itself
  // times out; the AI SDK retried it by default before maxRetries: 0.
  const networkErrorCodes = [
    "ECONNRESET",
    "ETIMEDOUT",
    "ECONNREFUSED",
    "UND_ERR_CONNECT_TIMEOUT",
  ];
  const networkErrorMessages = [
    "fetch failed",
    "terminated",
    "Unexpected end of JSON input",
  ];

  return (
    networkErrorCodes.some((code) => errorText.includes(code)) ||
    networkErrorMessages.some((msg) => errorText.includes(msg))
  );
}

/**
 * Escape hatch for lower-level calls that do not already go through our shared
 * `createGenerateText()` / `createGenerateObject()` wrappers. Most LLM call
 * sites should not use this directly because those wrappers already apply
 * network and provider-level retries.
 *
 * Retries an async function on transient network errors with exponential
 * backoff. Also supports custom retry conditions (e.g., validation errors).
 */
export async function withNetworkRetry<T>(
  fn: () => Promise<T>,
  options: {
    label: string;
    shouldRetry?: (error: unknown) => boolean;
    // Veto for callers where re-running the operation is unsafe (e.g. a
    // tool with side effects already executed inside it).
    canRetry?: () => boolean;
    redactLogs?: boolean;
  },
): Promise<T> {
  const { label, shouldRetry, canRetry } = options;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const isNetworkError = isTransientNetworkError(error);
      const isCustomRetryable = shouldRetry?.(error) ?? false;
      const isRetryable =
        (isNetworkError || isCustomRetryable) && (canRetry?.() ?? true);

      if (isRetryable && attempt < MAX_RETRIES) {
        const errorType = isNetworkError ? "network" : "validation";
        logger.warn(`Retrying after ${errorType} error`, {
          label,
          attempt,
          maxRetries: MAX_RETRIES,
          errorType,
          error: options.redactLogs ? "[redacted]" : error,
        });

        // Exponential backoff: 1s, 2s, 4s
        const delayMs = 1000 * 2 ** attempt;
        await sleep(delayMs);
        continue;
      }

      throw error;
    }
  }

  // Should never reach here, but TypeScript needs it
  throw new Error("Unexpected: exceeded retry loop");
}

interface LLMErrorInfo {
  // Exhausted balance: never retry the same model, but a fallback model on
  // another provider may still work, so callers treat this separately.
  isInsufficientCredits: boolean;
  isRateLimit: boolean;
  retryAfterMs?: number;
  retryable: boolean;
}

/**
 * Extracts error information to detect LLM rate limits across providers.
 * Supports OpenAI, Anthropic, Google, and OpenRouter error formats.
 * Also handles p-retry's FailedAttemptError wrapper.
 */
export function extractLLMErrorInfo(error: unknown): LLMErrorInfo {
  // biome-ignore lint/suspicious/noExplicitAny: existing loose external shape
  const err = error as any;
  const wrappedError = err?.error ?? err;
  const original = RetryError.isInstance(wrappedError)
    ? wrappedError.lastError
    : wrappedError;
  const cause = original?.cause ?? original;

  const status: number | undefined =
    cause?.status ??
    cause?.statusCode ??
    original?.status ??
    original?.statusCode ??
    cause?.response?.status;
  const message: string = cause?.message ?? original?.message ?? "";
  const errorCodes = [
    cause?.code,
    original?.code,
    cause?.error?.code,
    cause?.error?.type,
    original?.error?.code,
    original?.error?.type,
    getResponseBodyErrorField(cause, "code"),
    getResponseBodyErrorField(cause, "type"),
    getResponseBodyErrorField(original, "code"),
    getResponseBodyErrorField(original, "type"),
  ].filter((code): code is string => typeof code === "string");
  // An unrelated wrapper code must not mask an exhausted balance reported
  // deeper in the provider body.
  const errorCode: string =
    errorCodes.find(
      (code) =>
        code === "insufficient_quota" || code === "credit_balance_exhausted",
    ) ??
    errorCodes[0] ??
    "";

  // An exhausted balance also arrives as a 429, but waiting never fixes it,
  // so it must not be retried as a rate limit.
  const isInsufficientCredits =
    status === 402 ||
    errorCode === "insufficient_quota" ||
    errorCode === "credit_balance_exhausted";

  const isRateLimit =
    !isInsufficientCredits &&
    (status === 429 ||
      errorCode === "rate_limit_exceeded" || // OpenAI
      errorCode === "rate_limit_error" || // Anthropic
      errorCode === "RESOURCE_EXHAUSTED" || // Google
      /rate.?limit/i.test(message) ||
      /quota.?exceeded/i.test(message) ||
      /too.?many.?requests/i.test(message));

  // Mirrors the statuses the AI SDK retried by default before maxRetries: 0
  // made this the only retry layer (408/409/429/5xx, incl. Anthropic 529).
  const isServerError =
    status === 408 ||
    status === 409 ||
    (status !== undefined && status >= 500) ||
    errorCode === "overloaded_error" ||
    /overloaded/i.test(message) ||
    /internal.?error/i.test(message) ||
    /server.?error/i.test(message);

  let retryAfterMs: number | undefined;
  const headers =
    cause?.response?.headers ??
    cause?.responseHeaders ??
    original?.responseHeaders;
  const retryAfterHeader: string | undefined = headers?.["retry-after"];
  const rateLimitResetHeader: string | undefined =
    headers?.["x-ratelimit-reset-requests"];

  if (retryAfterHeader) {
    retryAfterMs = parseRetryAfterHeader(retryAfterHeader);
  }
  if (retryAfterMs === undefined && rateLimitResetHeader) {
    retryAfterMs = parseRateLimitResetHeader(rateLimitResetHeader);
  }

  if (!retryAfterMs) {
    const retryMatch = message.match(/retry.?after\s+(\d+)/i);
    if (retryMatch) {
      retryAfterMs = Number.parseInt(retryMatch[1], 10) * 1000;
    }
  }

  if (retryAfterMs !== undefined) {
    retryAfterMs = Math.min(retryAfterMs, MAX_RETRY_DELAY_MS);
  }

  return {
    // Explicit exhausted-credit codes win over server-error message matches.
    retryable: !isInsufficientCredits && (isRateLimit || isServerError),
    isRateLimit,
    isInsufficientCredits,
    retryAfterMs,
  };
}

/**
 * Retries an LLM operation with exponential backoff on rate limits.
 * Uses p-retry with custom delay calculation that honors Retry-After headers.
 */
export async function withLLMRetry<T>(
  operation: () => Promise<T>,
  options: {
    label: string;
    maxRetries?: number;
    // Veto for callers where re-running the operation is unsafe (e.g. a
    // tool with side effects already executed inside it).
    canRetry?: () => boolean;
  },
): Promise<T> {
  const { label, maxRetries = 3, canRetry } = options;

  return pRetry(operation, {
    retries: maxRetries,
    minTimeout: 0,
    onFailedAttempt: async ({ error, attemptNumber, retriesLeft }) => {
      const errorInfo = extractLLMErrorInfo(error);

      if (!errorInfo.retryable || !(canRetry?.() ?? true)) {
        throw error;
      }

      // p-retry also calls this after the final attempt; sleeping then only
      // delays the fallback model.
      if (retriesLeft === 0) return;

      const baseDelayMs = 2000 * 2 ** (attemptNumber - 1);
      const delayMs =
        errorInfo.retryAfterMs ?? Math.min(baseDelayMs, MAX_RETRY_DELAY_MS);
      const jitter = Math.random() * 0.1 * delayMs;
      const totalDelayMs = Math.min(delayMs + jitter, MAX_RETRY_DELAY_MS);

      logger.warn("LLM rate limit error, retrying", {
        label,
        attemptNumber,
        maxRetries,
        delayMs: Math.round(totalDelayMs),
        isRateLimit: errorInfo.isRateLimit,
        retryAfterMs: errorInfo.retryAfterMs,
      });

      await sleep(totalDelayMs);
    },
  });
}

// Retry-After is either delay-seconds or an HTTP date.
function parseRetryAfterHeader(header: string): number | undefined {
  const seconds = Number(header);
  if (header.trim() !== "" && Number.isFinite(seconds)) {
    return Math.max(0, seconds * 1000);
  }
  const retryDate = new Date(header);
  if (!Number.isNaN(retryDate.getTime())) {
    return Math.max(0, retryDate.getTime() - Date.now());
  }
  return;
}

// OpenAI sends x-ratelimit-reset-requests as a duration such as "120ms",
// "1s", or "6m0s", not as plain seconds.
function parseRateLimitResetHeader(header: string): number | undefined {
  const value = header.trim();
  if (/^\d+(\.\d+)?$/.test(value)) {
    return Number(value) * 1000;
  }

  const durationPattern = /(\d+(?:\.\d+)?)(ms|s|m|h)/g;
  let totalMs = 0;
  let matchedLength = 0;
  for (const match of value.matchAll(durationPattern)) {
    const amount = Number(match[1]);
    const unitMs =
      match[2] === "ms"
        ? 1
        : match[2] === "s"
          ? 1000
          : match[2] === "m"
            ? 60_000
            : 3_600_000;
    totalMs += amount * unitMs;
    matchedLength += match[0].length;
  }

  return matchedLength === value.length && matchedLength > 0
    ? totalMs
    : undefined;
}

function getResponseBodyErrorField(
  // biome-ignore lint/suspicious/noExplicitAny: existing loose external shape
  error: any,
  field: "code" | "type",
): string | undefined {
  const fromData = error?.data?.error?.[field];
  if (typeof fromData === "string") return fromData;
  if (typeof error?.responseBody !== "string") return;
  try {
    const body = JSON.parse(error.responseBody);
    const fromBody = body?.error?.[field];
    return typeof fromBody === "string" ? fromBody : undefined;
  } catch {
    return;
  }
}
