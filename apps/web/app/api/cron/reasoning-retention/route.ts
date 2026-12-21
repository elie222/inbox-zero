import { NextResponse } from "next/server";
import { env } from "@/env";
import { hasCronSecret, hasPostCronSecret } from "@/utils/cron";
import { captureException } from "@/utils/error";
import { type RequestWithLogger, withError } from "@/utils/middleware";
import {
  enforceConfiguredReasoningRetention,
  enforceDraftSentTextRetention,
} from "@/utils/privacy/reasoning-retention";
import { enforceThreadSummaryRetention } from "@/utils/thread-summary/retention";
import { enforceSentMessageOpenDetailsRetention } from "@/utils/email/sent-message-open/retention";

export const maxDuration = 300;

export const GET = withError("cron/reasoning-retention", async (request) => {
  if (!hasCronSecret(request)) {
    captureException(
      new Error("Unauthorized request: api/cron/reasoning-retention"),
    );
    return new Response("Unauthorized", { status: 401 });
  }

  return runReasoningRetention(request);
});

export const POST = withError("cron/reasoning-retention", async (request) => {
  if (!(await hasPostCronSecret(request))) {
    captureException(
      new Error("Unauthorized cron request: api/cron/reasoning-retention"),
    );
    return new Response("Unauthorized", { status: 401 });
  }

  return runReasoningRetention(request);
});

async function runReasoningRetention(request: RequestWithLogger) {
  const [reasoning, draftSentText, threadSummaries, sentMessageOpens] =
    await Promise.all([
      enforceConfiguredReasoningRetention({
        days: env.REASONING_RETENTION_DAYS,
        logger: request.logger,
      }),
      enforceDraftSentTextRetention({
        days: env.DRAFT_SENT_TEXT_RETENTION_DAYS,
        logger: request.logger,
      }),
      // Auto Summarize's stored AI summaries of email content.
      enforceThreadSummaryRetention({ logger: request.logger }),
      // Recent Opens' stored subjects and recipients.
      enforceSentMessageOpenDetailsRetention({ logger: request.logger }),
    ]);

  return NextResponse.json({
    reasoning,
    draftSentText,
    threadSummaries,
    sentMessageOpens,
  });
}
