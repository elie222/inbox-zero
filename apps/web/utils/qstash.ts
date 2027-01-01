import { SignatureError } from "@upstash/qstash";
import { verifySignatureAppRouter } from "@upstash/qstash/nextjs";
import { env } from "@/env";
import {
  INTERNAL_API_KEY_HEADER,
  isValidInternalApiKey,
} from "@/utils/internal-api";
import type { NextHandler, RequestWithLogger } from "@/utils/middleware";

export function withQstashOrInternal(
  handler: NextHandler<RequestWithLogger>,
): NextHandler<RequestWithLogger> {
  return async (request, context) => {
    if (
      request.headers.has(INTERNAL_API_KEY_HEADER) &&
      isValidInternalApiKey(request.headers, request.logger)
    ) {
      return handler(request, context);
    }

    if (env.QSTASH_TOKEN) {
      let handlerStarted = false;
      const verified = verifySignatureAppRouter(
        (req: Request, params?: { params?: Record<string, string> }) => {
          handlerStarted = true;
          return handler(req as RequestWithLogger, normalizeContext(params));
        },
      );
      try {
        return await verified(request, context);
      } catch (error) {
        // verifySignatureAppRouter lets receiver.verify()'s SignatureError bubble up
        // instead of returning 403, which turns invalid signatures into 500s.
        if (!handlerStarted && error instanceof SignatureError) {
          request.logger.warn("Invalid QStash signature", {
            error: error.message,
          });
          return new Response("Invalid signature", { status: 403 });
        }
        throw error;
      }
    }

    if (!isValidInternalApiKey(request.headers, request.logger)) {
      return new Response("Unauthorized", { status: 401 });
    }

    return handler(request, context);
  };
}

function normalizeContext(params?: { params?: Record<string, string> }) {
  return { params: Promise.resolve(params?.params ?? {}) };
}
