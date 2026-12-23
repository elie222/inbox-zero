import {
  captureException as sentryCaptureException,
  setUser,
} from "@sentry/nextjs";
import { APICallError, NoObjectGeneratedError, RetryError } from "ai";
import type { FlattenedValidationErrors } from "next-safe-action";
import {
  type EmailProviderRateLimitProvider,
  getProviderRateLimitApiErrorType,
  getProviderRateLimitMessageLabel,
  isProviderRateLimitModeError,
} from "@/utils/email/rate-limit-mode-error";
import { extractErrorInfo } from "@/utils/gmail/retry";
import { createScopedLogger, type Logger } from "@/utils/logger";

// biome-ignore lint/suspicious/noExplicitAny: existing loose external shape
export type ErrorMessage = { error: string; data?: any };
export type ZodError = {
  error: { issues: { code: string; message: string }[] };
};
export type ApiErrorType = {
  type: string;
  message?: string;
  code: number;
};

const RATE_LIMIT_MESSAGE_TEMPLATE =
  "{provider} is temporarily limiting requests. Please try again shortly.";
export const EMAIL_PROVIDER_RATE_LIMIT_MESSAGE =
  "Your email provider is temporarily limiting requests. Please try again shortly.";
export const UNEXPECTED_ACTION_ERROR_MESSAGE = "An unknown error occurred.";

export function getEmailProviderRateLimitMessage(
  provider: EmailProviderRateLimitProvider,
) {
  return RATE_LIMIT_MESSAGE_TEMPLATE.replace(
    "{provider}",
    getProviderRateLimitMessageLabel(provider),
  );
}

// biome-ignore lint/suspicious/noExplicitAny: existing loose external shape
export function isError(value: any): value is ErrorMessage | ZodError {
  return value?.error;
}

export function isGmailError(
  error: unknown,
): error is { code: number; errors: { message: string }[] } {
  return (
    typeof error === "object" &&
    error !== null &&
    // biome-ignore lint/suspicious/noExplicitAny: existing loose external shape
    Array.isArray((error as any).errors) &&
    // biome-ignore lint/suspicious/noExplicitAny: existing loose external shape
    (error as any).errors.length > 0
  );
}

export type CaptureExceptionContext = {
  // emailAccountId is set automatically via:
  // - Frontend: SentryIdentify component
  // - API routes: emailAccountMiddleware
  // - Server actions: actionClient
  // Only pass explicitly for code outside these contexts (e.g., cron jobs).
  emailAccountId?: string | null;
  userId?: string | null;
  userEmail?: string;
  // biome-ignore lint/suspicious/noExplicitAny: existing loose external shape
  extra?: Record<string, any>;
  tags?: Record<string, string>;
  sampleRate?: number;
};

export type LlmRepairMetadata = {
  attempted: true;
  successful: boolean;
  label: string;
  provider: string;
  model: string;
  inputLength: number;
  inputFingerprint: string;
  startsWithQuote: boolean;
  startsWithBrace: boolean;
  startsWithBracket: boolean;
  looksCodeFenced: boolean;
  candidateKindsTried: string[];
  successfulCandidateKind?: string;
};

const LLM_REPAIR_METADATA_KEY = "__llmRepairMetadata";

export function attachLlmRepairMetadata(
  error: unknown,
  metadata: LlmRepairMetadata | undefined,
) {
  if (!metadata || typeof error !== "object" || error === null) return;

  const target = error as Record<string, unknown>;

  // Diagnostic metadata must never turn the original model error into a
  // webhook-processing failure for frozen or otherwise immutable errors.
  if (!Object.isExtensible(target)) return;

  try {
    target[LLM_REPAIR_METADATA_KEY] = metadata;
  } catch {
    return;
  }
}

const BROWSER_NETWORK_ERROR_MESSAGES = new Set([
  "Load failed",
  "Failed to fetch",
  "NetworkError when attempting to fetch resource",
  "NetworkError when attempting to fetch resource.",
]);

// Browsers reject in-flight fetches with a TypeError when a tab is
// backgrounded, navigated away from, or loses connectivity.
export function isBrowserNetworkError(error: unknown): boolean {
  return (
    error instanceof TypeError &&
    BROWSER_NETWORK_ERROR_MESSAGES.has(error.message)
  );
}

export function captureException(
  error: unknown,
  context: CaptureExceptionContext = {},
) {
  if (isBrowserNetworkError(error)) {
    // biome-ignore lint/suspicious/noConsole: client-safe warning for transient browser network aborts
    console.warn("Transient browser network error", error);
    return;
  }

  if (isKnownApiError(error) || isHandledUserKeyError(error)) {
    const logger = createScopedLogger("captureException");
    logger.warn("Known API error", { error, context });
    return;
  }

  const { sampleRate, userEmail, emailAccountId, userId, extra } = context;
  if (
    Number.isFinite(sampleRate) &&
    process.env.NODE_ENV === "production" &&
    Math.random() >= (sampleRate as number)
  ) {
    return;
  }

  if (userEmail) setUser({ email: userEmail });

  const llmRepair = getLlmRepairMetadata(error);
  const sentryExtra = {
    ...extra,
    ...(llmRepair ? { llmRepair } : {}),
    ...(emailAccountId && { emailAccountId }),
    ...(userId && { userId }),
  };

  sentryCaptureException(error, {
    extra: Object.keys(sentryExtra).length > 0 ? sentryExtra : undefined,
    ...(context.tags && { tags: context.tags }),
  });
}

function getLlmRepairMetadata(error: unknown): LlmRepairMetadata | undefined {
  if (typeof error !== "object" || error === null) return;

  const metadata = (error as Record<string, unknown>)[LLM_REPAIR_METADATA_KEY];
  if (!metadata || typeof metadata !== "object") return;

  return metadata as LlmRepairMetadata;
}

export type ActionError<E extends object = Record<string, unknown>> = {
  error: string;
} & E;
export type ServerActionResponse<
  T,
  E extends object = Record<string, unknown>,
> = ActionError<E> | T;

// This class is used to throw error messages that are safe to expose to the client.
export class SafeError extends Error {
  safeMessage?: string;
  statusCode?: number;

  constructor(safeMessage?: string, statusCode?: number) {
    super(safeMessage);
    this.name = "SafeError";
    this.safeMessage = safeMessage;
    this.statusCode = statusCode;
  }
}

export class DraftNotFoundError extends SafeError {
  constructor(safeMessage: string) {
    super(safeMessage);
    this.name = "DraftNotFoundError";
  }
}

export class EmailProviderRateLimitError extends Error {
  constructor() {
    super(EMAIL_PROVIDER_RATE_LIMIT_MESSAGE);
    this.name = "EmailProviderRateLimitError";
  }
}

const INVALID_GRANT_ERROR_MARKERS = ["invalid_grant", "AADSTS50173"] as const;

export function isInvalidGrantError(error: unknown): boolean {
  const message = getErrorMessage(error);
  if (!message) return false;

  return INVALID_GRANT_ERROR_MARKERS.some((marker) => message.includes(marker));
}

export function isGmailInsufficientPermissionsError(error: unknown): boolean {
  return extractErrorInfo(error).reason === "insufficientPermissions";
}

export function isGmailRateLimitExceededError(error: unknown): boolean {
  const errorInfo = extractErrorInfo(error);
  return (
    errorInfo.reason === "rateLimitExceeded" ||
    errorInfo.reason === "userRateLimitExceeded" ||
    /user-rate limit exceeded/i.test(errorInfo.errorMessage)
  );
}

export function isGmailQuotaExceededError(error: unknown): boolean {
  return extractErrorInfo(error).reason === "quotaExceeded";
}

export const GMAIL_SERVICE_UNAVAILABLE_MESSAGE =
  "Gmail isn't enabled for this Google account. If it's a work or school account, ask your Google Workspace admin to enable Gmail. Otherwise, set up Gmail for it or connect a different account, then try again.";

// Only the explicit message is reliable: a bare failedPrecondition is also
// returned for transient failures on mailboxes where Gmail is enabled.
export function isGmailServiceUnavailableError(error: unknown): boolean {
  return /mail service not enabled/i.test(extractErrorInfo(error).errorMessage);
}

export function isIncorrectAPIKeyError(error: APICallError): boolean {
  return (
    error.message.includes("Incorrect API key provided") ||
    error.statusCode === 401
  );
}

export function isInvalidAIModelError(error: APICallError): boolean {
  const message = error.message.toLowerCase();

  // OpenAI: "The model `xyz` does not exist or you do not have access to it"
  if (
    error.message.includes("does not exist or you do not have access to it")
  ) {
    return true;
  }
  // Anthropic: 404 with "not_found_error"
  if (error.statusCode === 404 && error.message.includes("not_found_error")) {
    return true;
  }
  // Bedrock: error message is just the model ID (e.g., "model: anthropic.claude-...")
  if (/^model:\s*\S+$/.test(error.message.trim())) {
    return true;
  }
  // OpenRouter: model deprecated or unavailable
  if (
    message.includes("testing period") ||
    message.includes("is deprecated") ||
    message.includes("no endpoints found for") ||
    message.includes("is not a valid model id")
  ) {
    return true;
  }
  // Google: retired model, e.g. "This model models/xyz is no longer available"
  if (/\bmodel\b.*\bis no longer available\b/.test(message)) {
    return true;
  }
  // Generic model-not-found patterns
  if (
    error.message.includes("model is not available") ||
    error.message.includes("model not found")
  ) {
    return true;
  }
  return false;
}

export function isAPIKeyDeactivatedError(error: APICallError): boolean {
  return error.message.includes("this API key has been deactivated");
}

export function isAnthropicInsufficientBalanceError(
  error: APICallError,
): boolean {
  return error.message.includes(
    "Your credit balance is too low to access the Anthropic API",
  );
}

export function isInsufficientCreditsError(error: APICallError): boolean {
  // OpenAI reports an exhausted balance as a 429 with this error type.
  return (
    error.statusCode === 402 ||
    getProviderErrorField(error, "type") === "insufficient_quota"
  );
}

// Gemini returns the same 429 RESOURCE_EXHAUSTED for a hit spending cap as for
// a rate limit, so only the message tells them apart.
export function isGeminiSpendingCapError(error: APICallError): boolean {
  return (
    error.statusCode === 429 &&
    getProviderErrorField(error, "status") === "RESOURCE_EXHAUSTED" &&
    error.message.includes("spending cap")
  );
}

// Retries wrap the provider's error, which carries the status and body.
export function getAIApiCallError(error: unknown): APICallError | null {
  if (APICallError.isInstance(error)) return error;
  if (RetryError.isInstance(error) && APICallError.isInstance(error.lastError))
    return error.lastError;
  return null;
}

const HANDLED_USER_KEY_ERROR = "__handledUserKeyError";

export function markAsHandledUserKeyError(error: unknown): void {
  if (typeof error !== "object" || error === null) return;
  (error as Record<string, unknown>)[HANDLED_USER_KEY_ERROR] = true;
}

export function isHandledUserKeyError(error: unknown): boolean {
  return (error as Record<string, unknown>)?.[HANDLED_USER_KEY_ERROR] === true;
}

// Handling AI quota/retry errors. This can be related to the user's own API quota or the system's quota.
export function isAiQuotaExceededError(error: RetryError): boolean {
  if (
    APICallError.isInstance(error.lastError) &&
    isInsufficientCreditsError(error.lastError)
  ) {
    return true;
  }

  const message = [error.message, getErrorMessage(error.lastError)]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  const quotaErrorMessages = [
    "exceeded your current quota",
    "quota exceeded",
    "rate limit reached",
    "rate_limit_reached",
    "too many requests",
    "hit a rate limit",
  ];
  return quotaErrorMessages.some((substr) => message.includes(substr));
}

export function isOutlookThrottlingError(error: unknown): boolean {
  // Our own 429s (e.g. a Gmail rate limit) already carry the right message.
  if (error instanceof SafeError) return false;
  const err = error as Record<string, unknown>;
  const code = err?.code as string | undefined;
  const statusCode = err?.statusCode as number | undefined;
  const message = err?.message as string | undefined;
  return (
    statusCode === 429 ||
    code === "ApplicationThrottled" ||
    code === "TooManyRequests" ||
    (typeof message === "string" &&
      (/MailboxConcurrency/i.test(message) ||
        message.includes("Request limit")))
  );
}

export function isOutlookAccessDeniedError(error: unknown): boolean {
  const err = error as Record<string, unknown>;
  const code = err?.code as string | undefined;
  const message =
    typeof err?.message === "string" ? err.message : String(err ?? "");
  return (
    code === "ErrorAccessDenied" ||
    code === "AccessDenied" ||
    message.includes("Access is denied. Check credentials and try again")
  );
}

export function isOutlookItemNotFoundError(error: unknown): boolean {
  const err = error as Record<string, unknown>;
  const code = err?.code as string | undefined;
  const message =
    typeof err?.message === "string" ? err.message : String(err ?? "");
  return (
    code === "ErrorItemNotFound" ||
    code === "itemNotFound" ||
    message.includes("not found in the store") ||
    message.includes("ResourceNotFound") ||
    message.includes("isn't an ID of an item")
  );
}

// The mailbox is unlicensed, soft-deleted, or on-premise, so the account
// can't be used until the user fixes it in Microsoft 365 and reconnects.
export function isOutlookMailboxUnavailableError(error: unknown): boolean {
  return (
    getErrorMessage(error)?.includes(
      "The mailbox is either inactive, soft-deleted",
    ) ?? false
  );
}

// Usually a mailbox over its storage quota. The account still works once the
// user frees up space, so this shouldn't disconnect it.
export function isOutlookMailboxFullError(error: unknown): boolean {
  return (
    getErrorMessage(error)?.includes("failed with a permanent mailbox error") ??
    false
  );
}

// Graph 5xx responses reach us only after the retry wrapper gives up, often
// with no error payload (the SDK leaves the message empty). They are outages
// on Microsoft's side, so there is nothing for us to fix. Matched on the
// GraphError shape because this module is also bundled for the client.
function isOutlookServerError(error: unknown): boolean {
  const err = error as Record<string, unknown> | null;
  return (
    typeof err?.statusCode === "number" &&
    err.statusCode >= 500 &&
    "requestId" in err &&
    "body" in err
  );
}

export function isKnownOutlookError(error: unknown): boolean {
  return (
    isOutlookThrottlingError(error) ||
    isOutlookAccessDeniedError(error) ||
    isOutlookItemNotFoundError(error) ||
    isOutlookMailboxUnavailableError(error) ||
    isOutlookMailboxFullError(error) ||
    isOutlookServerError(error)
  );
}

// Provider content moderation refused to produce structured output. Retrying
// the same model is futile; a fallback model may succeed. Handles p-retry
// context wrappers that expose the real error on an `error` property.
export function isContentFilterRefusal(error: unknown): boolean {
  const unwrapped = (error as { error?: unknown })?.error ?? error;
  return (
    NoObjectGeneratedError.isInstance(unwrapped) &&
    unwrapped.finishReason === "content-filter"
  );
}

// we don't want to capture these errors in Sentry
export function isKnownApiError(error: unknown): boolean {
  // A spent budget on our key needs someone to raise it, unlike the rate
  // limits other 429s are. On a user's key it's marked handled instead.
  const apiError = getAIApiCallError(error);
  if (apiError && isGeminiSpendingCapError(apiError)) return false;

  return (
    isProviderRateLimitModeError(error) ||
    isGmailInsufficientPermissionsError(error) ||
    isGmailRateLimitExceededError(error) ||
    isGmailQuotaExceededError(error) ||
    isGmailServiceUnavailableError(error) ||
    isKnownOutlookError(error) ||
    isContentFilterRefusal(error) ||
    (APICallError.isInstance(error) &&
      (isIncorrectAPIKeyError(error) ||
        isInvalidAIModelError(error) ||
        isAPIKeyDeactivatedError(error) ||
        isAnthropicInsufficientBalanceError(error))) ||
    (RetryError.isInstance(error) && isAiQuotaExceededError(error)) ||
    (error instanceof Error && isKnownAIErrorMessage(error.message))
  );
}

export function checkCommonErrors(
  error: unknown,
  url: string,
  logger: Logger,
): ApiErrorType | null {
  if (isProviderRateLimitModeError(error)) {
    const apiErrorType = getProviderRateLimitApiErrorType(error.provider);
    logger.warn("Provider rate-limit mode active for url", {
      url,
      provider: error.provider,
      retryAt: error.retryAt,
    });
    return {
      type: apiErrorType,
      message: getEmailProviderRateLimitMessage(error.provider),
      code: 429,
    };
  }

  if (isGmailInsufficientPermissionsError(error)) {
    logger.warn("Gmail insufficient permissions error for url", { url });
    return {
      type: "Gmail Insufficient Permissions",
      message:
        "You must grant all Gmail permissions to use the app. Please log out and log in again to grant permissions.",
      code: 403,
    };
  }

  if (isGmailServiceUnavailableError(error)) {
    logger.warn("Gmail not enabled for account for url", { url });
    return {
      type: "Gmail Service Unavailable",
      message: GMAIL_SERVICE_UNAVAILABLE_MESSAGE,
      code: 403,
    };
  }

  if (isGmailRateLimitExceededError(error)) {
    logger.warn("Gmail rate limit exceeded for url", { url });
    return {
      type: getProviderRateLimitApiErrorType("google"),
      message: getEmailProviderRateLimitMessage("google"),
      code: 429,
    };
  }

  if (isGmailQuotaExceededError(error)) {
    logger.warn("Gmail quota exceeded for url", { url });
    return {
      type: "Gmail Quota Exceeded",
      message: "You have exceeded the Gmail quota. Please try again later.",
      code: 429,
    };
  }

  if (isOutlookThrottlingError(error)) {
    logger.warn("Outlook throttling error for url", { url });
    return {
      type: getProviderRateLimitApiErrorType("microsoft"),
      message: getEmailProviderRateLimitMessage("microsoft"),
      code: 429,
    };
  }

  if (isOutlookAccessDeniedError(error)) {
    logger.warn("Outlook access denied error for url", { url });
    return {
      type: "Outlook Access Denied",
      message:
        "Access to the mailbox was denied. The account may need to be reconnected.",
      code: 403,
    };
  }

  if (isOutlookItemNotFoundError(error)) {
    logger.warn("Outlook item not found for url", { url });
    return {
      type: "Outlook Item Not Found",
      message: "The requested email was not found. It may have been deleted.",
      code: 404,
    };
  }

  if (isOutlookServerError(error)) {
    logger.warn("Outlook service unavailable for url", {
      url,
      statusCode: (error as { statusCode: number }).statusCode,
    });
    return {
      type: "Outlook Service Unavailable",
      message:
        "Microsoft is temporarily unavailable. Please try again shortly.",
      code: 503,
    };
  }

  if (RetryError.isInstance(error) && isAiQuotaExceededError(error)) {
    logger.warn("AI quota exceeded for url", { url });
    return {
      type: "AI Quota Exceeded",
      message: `AI error: ${error.message}`,
      code: 429,
    };
  }

  return null;
}

export function getErrorMessage(error: unknown): string | undefined {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;

  const outer = asRecord(error);
  if (!outer) return;

  const directMessage = getStringProp(outer, "message");
  if (directMessage) return directMessage;

  const nested = asRecord(outer.error);
  if (!nested) return;

  return getStringProp(nested, "message");
}

export function getUserFacingErrorMessage(
  error: unknown,
  fallback = "An unexpected error occurred. Please try again.",
): string {
  const message = getErrorMessage(error);
  if (!message) return fallback;

  const parsed = parseJsonRecord(message);
  if (!parsed) return message;

  return getErrorMessage(parsed) || getStringProp(parsed, "error") || message;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function getStringProp(
  obj: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = obj[key];
  return typeof value === "string" ? value : undefined;
}

function parseJsonRecord(message: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(message));
  } catch {
    return null;
  }
}

// --- Safe Action Error Handling ---

type FlattenedErrors = FlattenedValidationErrors<Record<string, string[]>>;

type SafeActionError = {
  serverError?: string;
  validationErrors?: FlattenedErrors;
  bindArgsValidationErrors?: readonly (FlattenedErrors | undefined)[];
};

type ActionErrorMessageOptions = {
  fallback?: string;
  prefix?: string;
};

/**
 * Extracts a user-friendly error message from a safe-action error result.
 * Expects flattened validation errors (defaultValidationErrorsShape: "flattened").
 *
 * @param error - The error object from safe-action
 * @param fallbackOrOptions - Either a fallback string, or options object with fallback/prefix
 *
 * @example
 * // Simple usage
 * getActionErrorMessage(error.error)
 *
 * @example
 * // With prefix (shows "Failed to save. <error>" or just "Failed to save" if no error)
 * getActionErrorMessage(error.error, { prefix: "Failed to save" })
 */
export function getActionErrorMessage(
  error: SafeActionError,
  fallbackOrOptions:
    | string
    | ActionErrorMessageOptions = "An unknown error occurred",
): string {
  const { fallback, prefix } =
    typeof fallbackOrOptions === "string"
      ? { fallback: fallbackOrOptions, prefix: undefined }
      : {
          fallback: fallbackOrOptions.fallback ?? "An unknown error occurred",
          prefix: fallbackOrOptions.prefix,
        };

  const message = extractActionErrorMessage(error);

  if (prefix) {
    return message ? `${prefix}. ${message}` : prefix;
  }

  return message || fallback;
}

export function assertActionSucceeded(
  result: SafeActionError | undefined,
): void {
  if (!result) return;

  const message = extractActionErrorMessage(result);
  if (message === EMAIL_PROVIDER_RATE_LIMIT_MESSAGE) {
    throw new EmailProviderRateLimitError();
  }
  if (message) throw new Error(message);
}

function extractActionErrorMessage(error: SafeActionError): string | null {
  if (error.serverError) {
    return error.serverError;
  }

  const messages = getValidationMessages(error.validationErrors);
  if (messages) return messages;

  if (error.bindArgsValidationErrors) {
    for (const ve of error.bindArgsValidationErrors) {
      const msg = getValidationMessages(ve);
      if (msg) return msg;
    }
  }

  return null;
}

function getValidationMessages(
  errors: FlattenedErrors | undefined,
): string | null {
  if (!errors) return null;

  const { formErrors, fieldErrors } = errors;
  const all = [...formErrors, ...Object.values(fieldErrors).flat()];

  return all.length > 0 ? all.join(". ") : null;
}

// Message-based fallback for AI errors that may lose their APICallError type
// (e.g., when wrapped by middleware like PostHog AI)
function isKnownAIErrorMessage(message: string): boolean {
  const patterns = [
    "Incorrect API key provided",
    "does not exist or you do not have access to it",
    "this API key has been deactivated",
    "credit balance is too low",
    "testing period",
    "model is not available",
    "model not found",
  ];
  return patterns.some((p) => message.includes(p));
}

function getProviderErrorField(
  error: APICallError,
  field: "type" | "status",
): string | undefined {
  type ProviderErrorBody = { error?: Record<string, unknown> } | undefined;
  const fromData = (error.data as ProviderErrorBody)?.error?.[field];
  if (typeof fromData === "string") return fromData;
  if (!error.responseBody) return;
  try {
    const body = JSON.parse(error.responseBody) as ProviderErrorBody;
    const fromBody = body?.error?.[field];
    return typeof fromBody === "string" ? fromBody : undefined;
  } catch {
    return;
  }
}
