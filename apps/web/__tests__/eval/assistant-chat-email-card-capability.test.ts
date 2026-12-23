// Import first: its vi.mock calls must register before the chat code loads.
import {
  mockSearchMessages,
  setupInboxWorkflowEval,
  shouldRunEval,
  TIMEOUT,
} from "@/__tests__/eval/assistant-chat-inbox-workflows-test-utils";
import { getMockMessage } from "@/__tests__/helpers";
import { afterAll, describe, expect, test } from "vitest";
import { captureAssistantChatTrace } from "@/__tests__/eval/assistant-chat-eval-utils";
import { describeEvalMatrix } from "@/__tests__/eval/models";
import { createEvalReporter } from "@/__tests__/eval/reporter";
import { judgeEvalOutput } from "@/__tests__/eval/semantic-judge";
import { createScopedLogger } from "@/utils/logger";
import { normalizeAssistantTagMarkup } from "@/components/assistant-chat/assistant-tag-normalization";

// pnpm --filter inbox-zero-ai test-ai eval/assistant-chat-email-card-capability

const reporter = createEvalReporter({
  evalName: "assistant-chat-email-card-capability",
});
const logger = createScopedLogger("eval-assistant-chat-email-card-capability");

describe.runIf(shouldRunEval)("Eval: email card capability", () => {
  setupInboxWorkflowEval();

  describeEvalMatrix("email card capability", (model, emailAccount) => {
    test(
      "keeps cards attached to their summaries when reordering similar IDs",
      async () => {
        const messages = [
          "Travel receipt",
          "Invoice due",
          "Project invitation",
        ].map((subject, index) =>
          getMockMessage({
            id: `message-${index}`,
            threadId: `AAQkADAwATM0MDAAMS1iNjlhLTQxZjAtYjAyMi1m${index}==`,
            from: "notifications@service.example",
            subject,
            snippet: subject,
          }),
        );
        mockSearchMessages.mockResolvedValue({ messages });
        const trace = await captureAssistantChatTrace({
          emailAccount,
          logger,
          supportsInlineEmailCards: true,
          messages: [
            {
              role: "user",
              content:
                "Search my inbox and summarize these emails in this order, with a card after each: project invitation, travel receipt, invoice due.",
            },
          ],
        });
        const result = trace.toolCalls.find(
          (call) => call.toolName === "searchInbox",
        )?.output as { messages: { cardRef: string }[] };
        const refs = [
          ...normalizeAssistantTagMarkup(trace.finalText).matchAll(
            /<email(?:-detail)?\b[^>]*threadid=["']([^"']+)["']/gi,
          ),
        ].map((match) => match[1]);
        const expected = [2, 0, 1].map(
          (index) => result.messages[index].cardRef,
        );
        expect(refs, trace.finalText).toEqual(expected);
        const judgement = await judgeEvalOutput({
          input: JSON.stringify(
            messages.map((message, index) => ({
              subject: message.subject,
              cardRef: result.messages[index].cardRef,
            })),
          ),
          output: trace.finalText,
          expected:
            "Each card immediately follows a summary of the email identified by its cardRef. Paraphrases are fine.",
          criterion: {
            name: "Summary and card correspondence",
            description:
              "Check the meaning of the text beside each card against the referenced subject. Reject swapped summaries or cards grouped separately from the summaries.",
          },
        });
        expect(judgement.pass, judgement.reasoning).toBe(true);
      },
      TIMEOUT,
    );

    test.each([
      { supportsInlineEmailCards: false, hasCardHistory: false },
      { supportsInlineEmailCards: false, hasCardHistory: true },
      { supportsInlineEmailCards: true, hasCardHistory: false },
      { supportsInlineEmailCards: true, hasCardHistory: true },
    ])(
      "formats email summaries for support=$supportsInlineEmailCards, history=$hasCardHistory",
      async ({ supportsInlineEmailCards, hasCardHistory }) => {
        const userPrompt =
          "Summarize my latest emails with a short note for each.";
        const trace = await captureAssistantChatTrace({
          emailAccount,
          logger,
          supportsInlineEmailCards,
          messages: [
            ...(hasCardHistory
              ? [
                  { role: "user" as const, content: "Summarize my inbox." },
                  {
                    role: "assistant" as const,
                    content:
                      '<emails><email threadid="thread-old" action="none">Review the update.</email></emails>',
                  },
                ]
              : []),
            { role: "user", content: userPrompt },
          ],
        });
        const output = trace.stepTexts.join("\n");
        const judgement = await judgeEvalOutput({
          input: userPrompt,
          output,
          expected: supportsInlineEmailCards
            ? "Writes its own readable text about each retrieved email and places an inline email card after that text. The card does not restate what the text already says."
            : "Summarizes the retrieved emails in readable markdown without custom email card markup, even if previous replies used cards.",
          criterion: {
            name: "Client-compatible email formatting",
            description:
              "The response provides useful email summaries in the representation the current client supports.",
          },
        });
        const hasCardMarkup = /<\/?(?:emails|email|email-detail)\b/i.test(
          output,
        );
        // The model's text carries the meaning, so cards must stay empty.
        const cardsAreEmpty = [
          // Same normalization the renderer applies, e.g. self-closing cards.
          ...normalizeAssistantTagMarkup(output).matchAll(
            /<(email-detail|email)(?![-\w])[^>]*>([\s\S]*?)<\/\1>/gi,
          ),
        ].every((match) => match[2].trim() === "");
        const pass =
          judgement.pass &&
          hasCardMarkup === supportsInlineEmailCards &&
          cardsAreEmpty;
        reporter.record({
          testName: `email summaries (support=${supportsInlineEmailCards}, history=${hasCardHistory})`,
          model: model.label,
          pass,
          actual: output,
        });

        expect(pass, judgement.reasoning).toBe(true);
      },
      TIMEOUT,
    );
  });

  afterAll(() => reporter.printReport());
});
