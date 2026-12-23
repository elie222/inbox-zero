import {
  MAIL_PROTOCOL_VERSION,
  mailHttpErrorResponse,
} from "@inboxzero/mail-core/protocol/mail-http";
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { createScopedLogger } from "@/utils/logger";
import type { RequestWithEmailProvider } from "@/utils/middleware";

const logger = createScopedLogger("mail-api/authorization");

export async function readMailRequestBody(request: NextRequest) {
  try {
    const body = await request.json();
    return { ok: true, body: body ?? {} } as const;
  } catch (error) {
    // A failed transport read can succeed on retry. Malformed JSON cannot.
    const invalid = error instanceof SyntaxError;
    const requestId = mailRequestId(request);
    if (!invalid) {
      logger.warn("Failed to read mail request body", {
        requestId,
        path: request.nextUrl?.pathname,
        errorName: error instanceof Error ? error.name : typeof error,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
    return {
      ok: false,
      response: NextResponse.json(
        mailHttpErrorResponse({
          requestId,
          code: invalid ? "invalid" : "unavailable",
          retryable: !invalid,
        }),
        { status: invalid ? 400 : 503 },
      ),
    } as const;
  }
}

export function mailRequestId(
  request: NextRequest,
  body?: { requestId?: string },
) {
  return (
    body?.requestId ||
    request.nextUrl.searchParams.get("requestId") ||
    request.headers.get("x-request-id") ||
    crypto.randomUUID()
  );
}

export function accountMismatchResponse(
  request: Pick<RequestWithEmailProvider, "auth">,
  accountId: string,
  requestId: string,
) {
  if (request.auth.emailAccountId === accountId) return null;
  return NextResponse.json(
    mailHttpErrorResponse({
      requestId,
      code: "forbidden",
      retryable: false,
    }),
    { status: 403 },
  );
}

export function bodyAccountMismatchResponse(
  accountId: string,
  body: unknown,
  requestId: string,
) {
  if (!hasMismatchedAccountId(body, accountId)) return null;
  return NextResponse.json(
    mailHttpErrorResponse({
      requestId,
      code: "forbidden",
      retryable: false,
    }),
    { status: 403 },
  );
}

export function unsupportedVersionResponse(
  requestId: string,
  version: unknown,
) {
  if (version === undefined || version === MAIL_PROTOCOL_VERSION) return null;
  return NextResponse.json(
    mailHttpErrorResponse({
      requestId,
      code: "unsupported_version",
      retryable: false,
    }),
    { status: 409 },
  );
}

export function sourceFailureResponse(
  result:
    | { status: "blocked_auth" }
    | {
        status: "paused";
        reason: "throttled" | "unavailable";
        retryAfterMs: number;
      },
  requestId: string,
) {
  if (result.status === "blocked_auth") {
    return NextResponse.json(
      mailHttpErrorResponse({
        requestId,
        code: "blocked_auth",
        retryable: true,
      }),
      { status: 401 },
    );
  }
  return NextResponse.json(
    mailHttpErrorResponse({
      requestId,
      code: result.reason === "throttled" ? "throttled" : "unavailable",
      retryable: true,
      retryAfterMs: result.retryAfterMs,
    }),
    { status: result.reason === "throttled" ? 429 : 503 },
  );
}

export function protocolVersionFromRequest(request: { nextUrl: URL }) {
  const raw = request.nextUrl.searchParams.get("protocolVersion");
  if (raw == null || raw === "") return;
  const version = Number(raw);
  return Number.isFinite(version) ? version : raw;
}

function hasMismatchedAccountId(value: unknown, accountId: string): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) {
    return value.some((item) => hasMismatchedAccountId(item, accountId));
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === "accountId" && typeof child === "string") {
      if (child !== accountId) return true;
      continue;
    }
    if (hasMismatchedAccountId(child, accountId)) return true;
  }
  return false;
}

export { MAIL_PROTOCOL_VERSION };
