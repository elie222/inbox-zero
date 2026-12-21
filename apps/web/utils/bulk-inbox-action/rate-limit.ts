import { isEmailProviderRateLimitError } from "@/utils/email/is-provider-rate-limit-error";
import { getProviderRateLimitRetryAfterSeconds } from "@/utils/email/rate-limit";

const DEFAULT_RATE_LIMIT_DELAY_MS = 30_000;

export function isRateLimitError(error: unknown, provider: string) {
  return (
    isEmailProviderRateLimitError({ error, provider }) ||
    (error instanceof Error &&
      isEmailProviderRateLimitError({ error: error.cause, provider }))
  );
}

/** When to try again, from the provider's Retry-After or a 30s default. */
export function getRateLimitedUntil(error: unknown, provider: string) {
  const providerError =
    error instanceof Error && error.cause ? error.cause : error;
  const retryAfterSeconds =
    getProviderRateLimitRetryAfterSeconds({ error, provider }) ??
    getProviderRateLimitRetryAfterSeconds({ error: providerError, provider });
  const delayMs = retryAfterSeconds
    ? retryAfterSeconds * 1000
    : DEFAULT_RATE_LIMIT_DELAY_MS;
  return Date.now() + delayMs;
}
