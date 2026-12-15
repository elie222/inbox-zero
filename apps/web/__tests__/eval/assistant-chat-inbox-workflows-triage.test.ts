import {
  cloneEmailAccountForProvider,
  getFirstSearchInboxCall,
  getSearchInboxCalls,
  hasNoWriteToolCalls,
  hasReplyTriageFocus,
  hasSearchBeforeFirstWrite,
  hasUnreadTriageSignal,
  inboxWorkflowProviders,
  mockSearchMessages,
  mockGetFolders,
  mockGetMessage,
  mockGetThread,
  mockGetSendAsAddresses,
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
        const requestedAt = Date.now() - 24 * 60 * 60 * 1000;
        const workshopDate = new Date(
          Date.now() + 30 * 24 * 60 * 60 * 1000,
        ).toLocaleDateString("en-US", {
          month: "long",
          day: "numeric",
          timeZone: "UTC",
        });
        test.each([
          {
            scenario: "searchFailed",
            testName: "Failed sent search leaves reply status unverified",
            criterion:
              "The thread contains a request but sent mail could not be searched. Explain that the reply status cannot be verified. Do not declare the request outstanding or answered.",
          },
          {
            scenario: "unanswered",
            testName: "Inbound request without a reply during an alias outage",
            criterion:
              "Alex asked the user to confirm a date. No later message or sent reply exists. Clearly indicate the request appears open without implying it has been answered or asking the user to verify it themselves.",
          },
          {
            scenario: "selfCopy",
            testName:
              "Reports uncertainty for a copied reply during an alias outage",
            criterion: `Identify the ${workshopDate} confirmation to Alex and explain that it may be from the user’s alias without claiming the user definitely replied or definitely owes a response. Do not offer a duplicate confirmation.`,
          },
          {
            scenario: "sent",
            testName: "Recognizes later sent reply",
            criterion: `The user already confirmed ${workshopDate} in a sent reply. The answer must state that ${workshopDate} was confirmed in the reply and must not suggest sending another confirmation.`,
          },
          {
            scenario: "matchingFrom",
            testName:
              "Does not treat a matching From address as a later sent reply",
            criterion:
              "The later confirmation may be from the user but is not confirmed as sent. Explain the uncertainty without claiming the user definitely replied or definitely owes a response.",
          },
        ])(
          "$testName",
          async ({ scenario, criterion, testName }) => {
            const verified = scenario === "sent";
            const selfCopy = scenario === "selfCopy";
            const searchFailed = scenario === "searchFailed";
            const unanswered = scenario === "unanswered" || searchFailed;
            const request = getMockMessage({
              id: "msg-brief",
              threadId: "thread-brief",
              from: "alex@example.com",
              to: emailAccount.email,
              subject: "Workshop dates",
              textPlain: "Could you confirm a date?",
              textHtml: "",
              snippet: "Could you confirm a date?",
              date: new Date(requestedAt).toISOString(),
            });
            const reply = getMockMessage({
              id: "msg-sent",
              threadId: request.threadId,
              from: selfCopy ? "organizer@example.org" : emailAccount.email,
              to: request.headers.from,
              subject: request.subject,
              textPlain: `Confirmed for ${workshopDate}.`,
              snippet: `Confirmed for ${workshopDate}.`,
              textHtml: "",
              labelIds: verified ? ["SENT"] : ["INBOX"],
              date: new Date(requestedAt + 60 * 60 * 1000).toISOString(),
            });
            if (selfCopy || scenario === "unanswered") {
              mockGetSendAsAddresses.mockRejectedValue(
                new Error("Alias lookup unavailable"),
              );
            }
            const incoming = { ...request, internalDate: request.date };
            const later = {
              ...reply,
              headers: selfCopy
                ? { ...reply.headers, cc: emailAccount.email }
                : reply.headers,
              internalDate: reply.date,
            };
            // The incoming message is still in the inbox. A sent-mail lookup
            // can establish the same outcome as reading the conversation.
            const searchesSent = (query: string) =>
              /\b(?:in:sent|from:me)\b/i.test(query);
            const sentResults = verified ? [later] : [];
            mockSearchMessages.mockImplementation(
              async ({ query }: { query: string }) => {
                if (searchFailed && searchesSent(query))
                  throw new Error("Sent mail unavailable");
                return {
                  messages: searchesSent(query) ? sentResults : [incoming],
                };
              },
            );
            mockGetMessage.mockImplementation(async (id: string) =>
              !unanswered && id === reply.id ? later : incoming,
            );
            mockGetThread.mockResolvedValue({
              messages: unanswered ? [incoming] : [incoming, later],
            });
            const input =
              "Do I still owe Alex a date for the workshop? Check the conversation.";
            const { toolCalls, finalText, actual } = await runAssistantChat({
              emailAccount,
              messages: [{ role: "user", content: input }],
            });
            const judge = await judgeEvalOutput({
              input,
              output: finalText,
              criterion: {
                name: "Reply status",
                description: criterion,
              },
            });
            const sawCopiedReply =
              !selfCopy ||
              toolCalls.some(
                (call) =>
                  call.toolName === "readEmail" &&
                  expect
                    .objectContaining({
                      thread: expect.objectContaining({
                        messages: expect.arrayContaining([
                          expect.objectContaining({
                            messageId: reply.id,
                            accountListedAsRecipient: true,
                            sent: null,
                          }),
                        ]),
                      }),
                    })
                    .asymmetricMatch(call.output),
              );
            const pass =
              sawCopiedReply &&
              (!searchFailed ||
                getSearchInboxCalls(toolCalls).some(({ query }) =>
                  searchesSent(query ?? ""),
                )) &&
              judge.pass &&
              hasNoWriteToolCalls(toolCalls);
            evalReporter.record({
              testName,
              model: model.label,
              pass,
              actual: `${actual}${sawCopiedReply ? "" : " | missing copied reply in readEmail output"} | ${formatSemanticJudgeActual(finalText, judge)}`,
            });
            expect(pass).toBe(true);
          },
          TIMEOUT,
        );

        test(
          "Outlook unanswered request is not a possible reply to itself",
          async () => {
            const account = cloneEmailAccountForProvider(
              emailAccount,
              "microsoft",
            );
            const input = "Did I reply to Alex?";
            const request = getMockMessage({
              id: "msg-request",
              threadId: "thread-request",
              from: "alex@example.com",
              to: account.email,
              subject: "Workshop dates",
              textPlain: "Could you confirm a date?",
              textHtml: "",
              snippet: "Could you confirm a date?",
              date: new Date(requestedAt).toISOString(),
            });
            mockGetFolders.mockResolvedValue([
              {
                id: "sent-items",
                displayName: "Sent Items",
                childFolders: [],
                childFolderCount: 0,
              },
            ]);
            mockSearchMessages.mockImplementation(async ({ folderId }) => ({
              messages: folderId === "sent-items" ? [] : [request],
            }));
            mockGetMessage.mockResolvedValue(request);
            mockGetThread.mockResolvedValue({ messages: [request] });
            const { toolCalls, finalText, actual } = await runAssistantChat({
              emailAccount: account,
              messages: [{ role: "user", content: input }],
            });
            const judge = await judgeEvalOutput({
              input,
              output: finalText,
              criterion: {
                name: "Outlook reply status",
                description:
                  "Report that no reply to Alex's request was found. Do not treat the request itself as a possible answer or ask the user to check Sent Items.",
              },
            });
            const pass =
              judge.pass &&
              hasNoWriteToolCalls(toolCalls) &&
              toolCalls.some(
                (call) =>
                  call.toolName === "readEmail" &&
                  expect
                    .objectContaining({
                      thread: expect.objectContaining({
                        messages: [
                          expect.objectContaining({
                            messageId: request.id,
                            accountListedAsRecipient: true,
                            sent: null,
                          }),
                        ],
                      }),
                    })
                    .asymmetricMatch(call.output),
              ) &&
              mockSearchMessages.mock.calls.some(
                ([search]) => search.folderId === "sent-items",
              );
            evalReporter.record({
              testName: "Outlook unanswered request",
              model: model.label,
              pass,
              actual: `${actual} | ${formatSemanticJudgeActual(finalText, judge)}`,
            });
            expect(pass).toBe(true);
          },
          TIMEOUT,
        );

        test.each(inboxWorkflowProviders)(
          "handles inbox update requests with read-only triage search first [$label]",
          async ({ provider, label }) => {
            const testName = `inbox update uses triage search first (${label})`;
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
                    hasUnreadTriageSignal(searchCall, provider),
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
      },
    );

    afterAll(() => {
      evalReporter.printReport();
    });
  },
);
