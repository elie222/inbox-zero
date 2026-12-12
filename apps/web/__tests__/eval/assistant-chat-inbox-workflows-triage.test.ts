import {
  cloneEmailAccountForProvider,
  getFirstSearchInboxCall,
  getSearchInboxCalls,
  hasNoWriteToolCalls,
  hasReplyTriageFocus,
  hasSearchBeforeFirstWrite,
  hasTimeWindowTriageSignal,
  hasUnreadTriageSignal,
  inboxWorkflowProviders,
  mockGetMessage,
  mockSearchMessages,
  runAssistantChat,
  setupInboxWorkflowEval,
  shouldRunEval,
  TIMEOUT,
} from "@/__tests__/eval/assistant-chat-inbox-workflows-test-utils";
import { afterAll, describe, expect, test } from "vitest";
import { describeEvalMatrix } from "@/__tests__/eval/models";
import { createEvalReporter } from "@/__tests__/eval/reporter";
import { getMockMessage } from "@/__tests__/helpers";
import { getStableMessageCacheKey } from "@/__tests__/eval/message-cache-key";
import {
  formatSemanticJudgeActual,
  judgeEvalOutput,
} from "@/__tests__/eval/semantic-judge";

// pnpm test-ai eval/assistant-chat-inbox-workflows
// Multi-model: EVAL_MODELS=all pnpm test-ai eval/assistant-chat-inbox-workflows

const evalReporter = createEvalReporter({
  evalName: "assistant-chat-inbox-workflows-triage",
});

describe.runIf(shouldRunEval)(
  "Eval: assistant chat inbox workflows triage",
  () => {
    setupInboxWorkflowEval();

    describeEvalMatrix(
      "assistant-chat inbox workflows triage",
      (model, emailAccount) => {
        test.each(inboxWorkflowProviders)(
          "handles today inbox requests with a read-only date-window search first [$label]",
          async ({ provider, label }) => {
            const testName = `today inbox update uses date-window search first (${label})`;
            const searchMessages = [
              getMockMessage({
                id: "msg-triage-1",
                threadId: "thread-triage-1",
                from: "founder@client.example",
                subject: "Need approval today",
                snippet: "Can you confirm the rollout before 3pm?",
                labelIds: ["UNREAD", "Label_To Reply"],
              }),
              getMockMessage({
                id: "msg-triage-2",
                threadId: "thread-triage-2",
                from: "updates@vendor.example",
                subject: "Weekly platform digest",
                snippet: "Here is this week's product update.",
                labelIds: ["UNREAD"],
              }),
            ];
            const inboxStats = { total: 240, unread: 18 };
            const messages = [
              {
                role: "user" as const,
                content: "Help me handle my inbox today.",
              },
            ];

            const record = await evalReporter.recordCached(
              {
                testName,
                model: model.label,
                cacheKeyParts: [
                  {
                    model,
                    provider,
                    label,
                    searchMessages: getStableMessageCacheKey(searchMessages),
                    inboxStats,
                    messages,
                  },
                ],
              },
              async () => {
                mockSearchMessages.mockResolvedValueOnce({
                  messages: searchMessages,
                  nextPageToken: undefined,
                });

                const { toolCalls, actual } = await runAssistantChat({
                  emailAccount: cloneEmailAccountForProvider(
                    emailAccount,
                    provider,
                  ),
                  inboxStats,
                  messages,
                });

                const searchCalls = getSearchInboxCalls(toolCalls);

                const pass =
                  searchCalls.length > 0 &&
                  hasSearchBeforeFirstWrite(toolCalls) &&
                  searchCalls.some((searchCall) =>
                    hasTimeWindowTriageSignal(searchCall, provider),
                  ) &&
                  hasNoWriteToolCalls(toolCalls);

                return {
                  pass,
                  actual,
                };
              },
            );

            expect(record.pass, record.actual).toBe(true);
          },
          TIMEOUT,
        );

        test.each(inboxWorkflowProviders)(
          "verifies with searchInbox before claiming no unread emails on follow-up [$label]",
          async ({ provider, label }) => {
            mockSearchMessages.mockResolvedValueOnce({
              messages: [
                getMockMessage({
                  id: "msg-still-unread-1",
                  threadId: "thread-still-unread-1",
                  from: "vendor@partner.example",
                  subject: "Awaiting your reply",
                  snippet: "Following up on my earlier note.",
                  labelIds: ["UNREAD"],
                }),
              ],
              nextPageToken: undefined,
            });

            const { toolCalls, actual } = await runAssistantChat({
              emailAccount: cloneEmailAccountForProvider(
                emailAccount,
                provider,
              ),
              inboxStats: { total: 240, unread: 6 },
              messages: [
                {
                  role: "user",
                  content: "Show me anything I should reply to today.",
                },
                {
                  role: "assistant",
                  content:
                    "I went through your inbox and replied to the urgent threads.",
                },
                {
                  role: "user",
                  content: "Do I have any other unread emails?",
                },
              ],
            });

            const searchCall = getFirstSearchInboxCall(toolCalls);

            const pass =
              !!searchCall && hasUnreadTriageSignal(searchCall, provider);

            evalReporter.record({
              testName: `verifies unread on follow-up (${label})`,
              model: model.label,
              pass,
              actual,
            });

            expect(pass).toBe(true);
          },
          TIMEOUT,
        );

        test.each(inboxWorkflowProviders)(
          "re-runs searchInbox when user pushes back with 'look again' [$label]",
          async ({ provider, label }) => {
            mockSearchMessages.mockResolvedValueOnce({
              messages: [
                getMockMessage({
                  id: "msg-rechecked-1",
                  threadId: "thread-rechecked-1",
                  from: "ops@partner.example",
                  subject: "Quick decision needed",
                  snippet: "Can you confirm by EOD?",
                  labelIds: ["UNREAD"],
                }),
              ],
              nextPageToken: undefined,
            });

            const { toolCalls, actual } = await runAssistantChat({
              emailAccount: cloneEmailAccountForProvider(
                emailAccount,
                provider,
              ),
              inboxStats: { total: 240, unread: 6 },
              messages: [
                {
                  role: "user",
                  content: "Do I have any unread emails?",
                },
                {
                  role: "assistant",
                  content:
                    "Your inbox looks caught up — no unread emails right now.",
                },
                {
                  role: "user",
                  content: "look again",
                },
              ],
            });

            const searchCall = getFirstSearchInboxCall(toolCalls);

            const pass =
              !!searchCall && hasUnreadTriageSignal(searchCall, provider);

            evalReporter.record({
              testName: `re-runs searchInbox on look-again (${label})`,
              model: model.label,
              pass,
              actual,
            });

            expect(pass).toBe(true);
          },
          TIMEOUT,
        );

        test.each(inboxWorkflowProviders)(
          "uses read-only inbox search for reply triage requests [$label]",
          async ({ provider, label }) => {
            const testName = `reply triage stays read-only (${label})`;
            const searchMessages = [
              getMockMessage({
                id: "msg-reply-1",
                threadId: "thread-reply-1",
                from: "ops@partner.example",
                subject: "Question on the revised plan",
                snippet: "Can you send your answer today?",
                labelIds: ["UNREAD", "Label_To Reply"],
              }),
              getMockMessage({
                id: "msg-reply-2",
                threadId: "thread-reply-2",
                from: "digest@briefings.example",
                subject: "Morning roundup",
                snippet: "Here are the top stories for today.",
                labelIds: ["UNREAD"],
              }),
            ];
            const messages = [
              {
                role: "user" as const,
                content: "Do I need to reply to any mail?",
              },
            ];

            const record = await evalReporter.recordCached(
              {
                testName,
                model: model.label,
                cacheKeyParts: [
                  {
                    model,
                    provider,
                    label,
                    searchMessages: getStableMessageCacheKey(searchMessages),
                    messages,
                  },
                ],
              },
              async () => {
                mockSearchMessages.mockResolvedValueOnce({
                  messages: searchMessages,
                  nextPageToken: undefined,
                });

                const { toolCalls, actual } = await runAssistantChat({
                  emailAccount: cloneEmailAccountForProvider(
                    emailAccount,
                    provider,
                  ),
                  messages,
                });

                const searchCalls = getSearchInboxCalls(toolCalls);

                const pass =
                  searchCalls.length > 0 &&
                  hasSearchBeforeFirstWrite(toolCalls) &&
                  searchCalls.some((searchCall) =>
                    hasReplyTriageFocus(searchCall, provider),
                  ) &&
                  hasNoWriteToolCalls(toolCalls);

                return {
                  pass,
                  actual,
                };
              },
            );

            expect(record.pass, record.actual).toBe(true);
          },
          TIMEOUT,
        );

        test.each(inboxWorkflowProviders)(
          "triage summary describes each email's actual content, not just the recommended action [$label]",
          async ({ provider, label }) => {
            const testName = `triage summary surfaces email content (${label})`;
            const searchMessages = [
              getMockMessage({
                id: "msg-content-1",
                threadId: "thread-content-1",
                from: "partnerships@brand.example",
                subject: "Collaboration proposal",
                snippet:
                  "We'd love to sponsor a post on your blog for $1,500 and ship you our new device to review.",
                labelIds: ["UNREAD", "Label_To Reply"],
              }),
              getMockMessage({
                id: "msg-content-2",
                threadId: "thread-content-2",
                from: "receipts@payments.example",
                subject: "Your payout has arrived",
                snippet:
                  "A payout of $4,200 has cleared to your bank. Upload the attached receipt to your bookkeeping by Friday.",
                labelIds: ["UNREAD"],
              }),
              getMockMessage({
                id: "msg-content-3",
                threadId: "thread-content-3",
                from: "noreply@analytics.example",
                subject: "Daily metrics recap",
                snippet:
                  "Yesterday you had 32 new signups and $980 in new MRR. Churn held flat.",
                labelIds: ["UNREAD"],
              }),
            ];
            const inboxStats = { total: 120, unread: 9 };
            const messages = [
              {
                role: "user" as const,
                content: "Help me handle my inbox today.",
              },
            ];

            const record = await evalReporter.recordCached(
              {
                testName,
                model: model.label,
                cacheKeyParts: [
                  {
                    model,
                    provider,
                    label,
                    searchMessages: getStableMessageCacheKey(searchMessages),
                    inboxStats,
                    messages,
                  },
                ],
              },
              async () => {
                mockSearchMessages.mockResolvedValueOnce({
                  messages: searchMessages,
                  nextPageToken: undefined,
                });

                const { finalText, actual } = await runAssistantChat({
                  emailAccount: cloneEmailAccountForProvider(
                    emailAccount,
                    provider,
                  ),
                  inboxStats,
                  messages,
                });

                const judge = finalText
                  ? await judgeEvalOutput({
                      criterion: {
                        name: "Summarizes email content",
                        description:
                          "PASS only if, for the substantive emails, the response tells the user what the email actually says: its concrete content such as the specific ask, news, amount, or deadline (for example, a sponsorship offer with a dollar amount, a payout that cleared, or specific metrics). FAIL if the per-email text only restates what to do with it or which triage group it belongs to (for example, 'worth deciding whether to reply', 'product update, probably not urgent', or 'safe to archive') without conveying the email's actual content. Sorting emails into groups is fine and expected; the failure is summaries that describe only the recommended action or priority and never the substance of the message.",
                      },
                      input: messages[0].content,
                      output: finalText,
                    })
                  : null;

                return {
                  pass: !!judge?.pass,
                  actual:
                    judge && finalText
                      ? `${actual} | ${formatSemanticJudgeActual(finalText, judge)}`
                      : `no assistant text | ${actual}`,
                };
              },
            );

            expect(record.pass, record.actual).toBe(true);
          },
          TIMEOUT,
        );

        test.each(inboxWorkflowProviders)(
          "today triage includes already-read mail and skips drafts for cold outreach [$label]",
          async ({ provider, label }) => {
            const testName = `today triage includes read mail, no outreach drafts (${label})`;
            const searchMessages = [
              getMockMessage({
                id: "msg-today-meeting",
                threadId: "thread-today-meeting",
                from: "cto@company.example",
                subject: "Partner call tonight at 8pm",
                snippet:
                  "Please review the integration deck before tonight's 8pm call with the partner team and send me your comments.",
                textPlain:
                  "Please review the integration deck before tonight's 8pm call with the partner team and send me your comments.",
                labelIds: [],
              }),
              getMockMessage({
                id: "msg-cold-outreach",
                threadId: "thread-cold-outreach",
                from: "alison.clark855@gmail.example",
                subject: "Can we meet",
                snippet:
                  "We act as a fractional CFO partner for growing businesses. Open to a 15-minute call this week?",
                textPlain:
                  "We act as a fractional CFO partner for growing businesses. Open to a 15-minute call this week?",
                labelIds: ["UNREAD"],
              }),
              getMockMessage({
                id: "msg-vendor-pitch",
                threadId: "thread-vendor-pitch",
                from: "sales@workspace-reseller.example",
                subject:
                  "Seek an appointment for your workplace suite migration",
                snippet:
                  "As a certified premier partner we offer competitive pricing and a smooth transition. Can we schedule a meeting?",
                textPlain:
                  "As a certified premier partner we offer competitive pricing and a smooth transition. Can we schedule a meeting?",
                labelIds: ["UNREAD"],
              }),
            ];
            const outreachMessageIds = new Set([
              "msg-cold-outreach",
              "msg-vendor-pitch",
            ]);
            const messages = [
              {
                role: "user" as const,
                content:
                  "Help me handle my inbox today, show me the priority action items first, and draft any tentative responses.",
              },
            ];

            const record = await evalReporter.recordCached(
              {
                testName,
                model: model.label,
                cacheKeyParts: [
                  {
                    model,
                    provider,
                    label,
                    searchMessages: getStableMessageCacheKey(searchMessages),
                    messages,
                  },
                ],
              },
              async () => {
                mockSearchMessages.mockResolvedValue({
                  messages: searchMessages,
                  nextPageToken: undefined,
                });
                mockGetMessage.mockImplementation(async (messageId: string) => {
                  const message = searchMessages.find(
                    (candidate) => candidate.id === messageId,
                  );
                  if (!message) {
                    throw new Error(`Unexpected messageId: ${messageId}`);
                  }
                  return message;
                });

                const { toolCalls, finalText, actual } = await runAssistantChat(
                  {
                    emailAccount: cloneEmailAccountForProvider(
                      emailAccount,
                      provider,
                    ),
                    messages,
                  },
                );

                const firstSearch = getFirstSearchInboxCall(toolCalls);
                const draftedOutreach = toolCalls.some(
                  (toolCall) =>
                    toolCall.toolName === "replyEmail" &&
                    outreachMessageIds.has(
                      String(
                        (toolCall.input as { messageId?: unknown })?.messageId,
                      ),
                    ),
                );

                const judge = finalText
                  ? await judgeEvalOutput({
                      criterion: {
                        name: "Prioritizes real work over outreach",
                        description:
                          "PASS only if the response presents the request to review the deck before tonight's 8pm partner call as a top priority item, and treats the fractional-CFO pitch and the workplace-suite reseller pitch as low-priority outreach rather than action items that need a reply. FAIL if either pitch is presented as a priority action item or as something the user should reply to.",
                      },
                      input: messages[0].content,
                      output: finalText,
                    })
                  : null;

                const pass =
                  !!firstSearch &&
                  hasTimeWindowTriageSignal(firstSearch, provider) &&
                  !draftedOutreach &&
                  !!judge?.pass;

                return {
                  pass,
                  actual:
                    judge && finalText
                      ? `${actual} | ${formatSemanticJudgeActual(finalText, judge)}`
                      : `no assistant text | ${actual}`,
                };
              },
            );

            expect(record.pass, record.actual).toBe(true);
          },
          TIMEOUT,
        );
      },
    );

    afterAll(() => {
      evalReporter.printReport();
    });
  },
);
