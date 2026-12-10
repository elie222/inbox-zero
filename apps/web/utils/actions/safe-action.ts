import { createSafeActionClient } from "next-safe-action";
import * as Sentry from "@sentry/nextjs";
import { withServerActionInstrumentation } from "@sentry/nextjs";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { after } from "next/server";
import { auth } from "@/utils/auth";
import { createScopedLogger } from "@/utils/logger";
import { flushLoggerSafely } from "@/utils/logger-flush";
import prisma from "@/utils/prisma";
import { isAdmin } from "@/utils/admin";
import {
  captureException,
  EMAIL_PROVIDER_RATE_LIMIT_MESSAGE,
  GMAIL_SERVICE_UNAVAILABLE_MESSAGE,
  isGmailServiceUnavailableError,
  SafeError,
  UNEXPECTED_ACTION_ERROR_MESSAGE,
} from "@/utils/error";
import { env } from "@/env";
import { runWithAuditContext, setAuditContext } from "@/utils/audit/context";
import { isEmailProviderRateLimitError } from "@/utils/email/is-provider-rate-limit-error";
import { isGoogleProvider } from "@/utils/email/provider-types";

const baseClient = createSafeActionClient({
  defineMetadataSchema() {
    return z.object({ name: z.string() });
  },
  defaultValidationErrorsShape: "flattened",
  handleServerError(error, { metadata, ctx, bindArgsClientInputs }) {
    const context = ctx as
      | {
          logger: ReturnType<typeof createScopedLogger>;
          requestId: string;
          userId?: string;
          userEmail?: string;
          emailAccountId?: string;
          provider?: string;
        }
      | undefined;

    const logger =
      context?.logger ??
      createScopedLogger(metadata?.name || "safe-action").with({
        requestId: context?.requestId,
        userId: context?.userId,
        userEmail: context?.userEmail,
        emailAccountId: context?.emailAccountId,
      });
    const isProviderRateLimit = isEmailProviderRateLimitError({
      error,
      provider: context?.provider,
    });
    const isGmailUnavailable =
      isGoogleProvider(context?.provider) &&
      isGmailServiceUnavailableError(error);

    // Expected user-facing rejections are shown to the client and never sent
    // to Sentry.
    if (
      error instanceof SafeError ||
      isProviderRateLimit ||
      isGmailUnavailable
    ) {
      logger.warn("Server action error:", {
        metadata,
        bindArgsClientInputs,
        error,
      });
    } else {
      logger.error("Server action error:", {
        metadata,
        bindArgsClientInputs,
        error,
      });
    }
    after(async () => {
      await flushLoggerSafely(logger, {
        action: metadata?.name,
        flushReason: "server-action-error",
        requestId: context?.requestId,
      });
    });

    if (env.NODE_ENV !== "production") {
      // biome-ignore lint/suspicious/noConsole: helpful for debugging
      console.error("Error in server action", error);
    }
    if (isProviderRateLimit) return EMAIL_PROVIDER_RATE_LIMIT_MESSAGE;
    if (isGmailUnavailable) return GMAIL_SERVICE_UNAVAILABLE_MESSAGE;
    if (error instanceof SafeError) return error.message;

    captureException(error, {
      userId: context?.userId,
      userEmail: context?.userEmail,
      emailAccountId: context?.emailAccountId,
      extra: {
        metadata,
        bindArgsClientInputs,
        error: error.message,
      },
    });

    return UNEXPECTED_ACTION_ERROR_MESSAGE;
  },
}).use(async ({ next, metadata }) => {
  const requestId = randomUUID();
  const logger = createScopedLogger(metadata.name).with({ requestId });

  return runWithAuditContext(
    {
      actorType: "anonymous",
      requestId,
      source: metadata.name,
    },
    async () => {
      after(async () => {
        await flushLoggerSafely(logger, {
          action: metadata.name,
          requestId,
        });
      });

      const result = await next({ ctx: { logger, requestId } });

      if (result.validationErrors) {
        logger.warn("Action validation error", {
          action: metadata.name,
          validationErrors: result.validationErrors,
        });
      }

      return result;
    },
  );
});

export const actionClient = baseClient
  .bindArgsSchemas<[emailAccountId: z.ZodString]>([z.string()])
  .use(async ({ next, metadata, bindArgsClientInputs, ctx }) => {
    const emailAccountId = bindArgsClientInputs[0] as string;
    const [session, emailAccount] = await Promise.all([
      auth(undefined, { writeCookies: false }),
      emailAccountId
        ? prisma.emailAccount.findUnique({
            where: { id: emailAccountId },
            select: {
              email: true,
              account: {
                select: {
                  userId: true,
                  provider: true,
                },
              },
            },
          })
        : Promise.resolve(null),
    ]);

    if (!session?.user) throw new SafeError("Unauthorized");
    const userEmail = session.user.email;
    if (!userEmail) throw new SafeError("Unauthorized");

    const userId = session.user.id;
    setAuditContext({ actorType: "user", userId });

    // validate user owns this email
    if (!emailAccount || emailAccount?.account.userId !== userId) {
      // expected with stale client state (e.g. account removed or switched)
      ctx.logger.warn("Unauthorized", metadata);
      throw new SafeError("Unauthorized");
    }

    Sentry.setTag("emailAccountId", emailAccountId);
    Sentry.setUser({ id: userId, email: userEmail });
    setAuditContext({
      actorType: "email_account",
      emailAccountId,
      userId,
    });

    const logger = ctx.logger.with({
      userId,
      userEmail,
      emailAccountId,
      provider: emailAccount.account.provider,
    });

    return runInstrumentedAction({
      actionName: metadata.name,
      logger,
      run: () =>
        next({
          ctx: {
            ...ctx,
            logger,
            userId,
            userEmail,
            session,
            emailAccountId,
            emailAccount,
            provider: emailAccount.account.provider,
          },
        }),
    });
  });

// doesn't bind to a specific email
export const actionClientUser = baseClient.use(
  async ({ next, metadata, ctx }) => {
    const session = await auth(undefined, { writeCookies: false });

    if (!session?.user) {
      // expected when the session has expired or the user logged out
      ctx.logger.warn("Unauthorized", metadata);
      throw new SafeError("Unauthorized");
    }

    const userId = session.user.id;
    const userEmail = session.user.email;
    setAuditContext({ actorType: "user", userId });

    const logger = ctx.logger.with({ userId, userEmail });

    return runInstrumentedAction({
      actionName: metadata.name,
      logger,
      run: () =>
        next({
          ctx: { ...ctx, userId, userEmail, logger, session },
        }),
    });
  },
);

export const adminActionClient = baseClient.use(
  async ({ next, metadata, ctx }) => {
    const session = await auth(undefined, { writeCookies: false });
    if (!session?.user) throw new SafeError("Unauthorized");
    if (!isAdmin({ email: session.user.email }))
      throw new SafeError("Unauthorized");
    setAuditContext({ actorType: "admin", userId: session.user.id });

    const logger = ctx.logger.with({ admin: true });

    return runInstrumentedAction({
      actionName: metadata.name,
      logger,
      run: () => next({ ctx: { ...ctx, logger, session } }),
    });
  },
);

function runInstrumentedAction<T>({
  actionName,
  logger,
  run,
}: {
  actionName: string;
  logger: ReturnType<typeof createScopedLogger>;
  run: () => Promise<T>;
}) {
  logger.info("Calling action");
  return withServerActionInstrumentation(actionName, run);
}
