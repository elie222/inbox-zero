import { captureException } from "@/utils/error";
import {
  EMAIL_ACCOUNT_HEADER,
  MICROSOFT_AUTH_EXPIRED_ERROR_CODE,
  NO_REFRESH_TOKEN_ERROR_CODE,
} from "@/utils/config";
import { prefixPath } from "@/utils/path";
import {
  getSWRFetchErrorMessage,
  normalizeSWRFetchErrorData,
} from "./swr-error";
import { redirectToSafeUrl } from "@/utils/redirect";

// https://swr.vercel.app/docs/error-handling#status-code-and-error-object
export const swrFetcher = async (
  url: string,
  init?: RequestInit | undefined,
  emailAccountId?: string | null,
  { redirectOnAuthError = true } = {},
) => {
  const headers = new Headers(init?.headers);

  if (emailAccountId) {
    headers.set(EMAIL_ACCOUNT_HEADER, emailAccountId);
  }

  const newInit = { ...init, headers };

  let res: Response;
  try {
    res = await fetch(url, newInit);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    // Browsers reject with an opaque "Failed to fetch" / "Load failed".
    const message =
      "Couldn't connect to Inbox Zero. Check your internet connection and try again.";
    const networkError: Error & { info?: Record<string, unknown> } = new Error(
      message,
      { cause: error },
    );
    // Error screens read the message from `info`, like a server error.
    networkError.info = { error: message };
    throw networkError;
  }

  if (!res.ok) {
    // Try to parse JSON, but handle cases where response isn't JSON (e.g. HMR 404s)
    let errorData: Record<string, unknown> = {};
    try {
      const payload: unknown = await res.json();
      errorData = normalizeSWRFetchErrorData(payload);
    } catch {
      // Response wasn't JSON - common during dev HMR, unexpected in production
      if (process.env.NODE_ENV !== "development") {
        console.error("Failed to parse error response as JSON", {
          url,
          status: res.status,
          statusText: res.statusText,
        });
      }
    }

    if (
      redirectOnAuthError &&
      emailAccountId &&
      needsEmailConsent(errorData.errorCode)
    ) {
      redirectToSafeUrl(prefixPath(emailAccountId, "/permissions/consent"));
      return;
    }

    const errorMessage = getSWRFetchErrorMessage(errorData);
    const error: Error & { info?: Record<string, unknown>; status?: number } =
      new Error(errorMessage);

    // Attach extra info to the error object.
    error.info = errorData;
    error.status = res.status;

    const isKnownError = errorData.isKnownError;

    if (!isKnownError) {
      captureException(error, {
        extra: {
          url,
          status: res.status,
          statusText: res.statusText,
          responseBody: error.info,
          extraMessage: "SWR fetch error",
        },
      });
    }

    throw error;
  }

  return res.json();
};

export function needsEmailConsent(code: unknown) {
  return (
    code === NO_REFRESH_TOKEN_ERROR_CODE ||
    code === MICROSOFT_AUTH_EXPIRED_ERROR_CODE
  );
}
