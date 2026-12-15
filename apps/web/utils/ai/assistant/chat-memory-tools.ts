import { type InferUITool, tool } from "ai";
import type { ModelMessage } from "ai";
import { z } from "zod";
import { getChatMemoryId } from "./chat-memory-id";
import { isDuplicateError } from "@/utils/prisma-helpers";
import prisma from "@/utils/prisma";
import { formatUtcDate } from "@/utils/date";
import type { Logger } from "@/utils/logger";
import { validateUserMemoryEvidence } from "./chat-memory-policy";

export const searchMemoriesTool = ({
  email,
  emailAccountId,
  logger,
}: {
  email: string;
  emailAccountId: string;
  logger: Logger;
}) =>
  tool({
    description:
      "Search saved chat memories from previous conversations. For broad recall requests, use an empty query.",
    inputSchema: z.object({
      query: z
        .string()
        .trim()
        .max(300)
        .describe(
          "Short topical query for specific lookups. Use an empty string for broad recall.",
        ),
    }),
    execute: async ({ query }) => {
      logger.trace("Tool call: search_memories", { email });
      try {
        const trimmedQuery = query.trim();
        const listRecentMemories = trimmedQuery.length === 0;
        const memories = await prisma.chatMemory.findMany({
          where: {
            emailAccountId,
            ...(listRecentMemories
              ? {}
              : {
                  content: {
                    contains: trimmedQuery,
                    mode: "insensitive" as const,
                  },
                }),
          },
          orderBy: { createdAt: "desc" },
          take: 10,
          select: {
            content: true,
            createdAt: true,
          },
        });

        if (memories.length === 0) {
          return { memories: [], message: "No matching memories found." };
        }

        return {
          memories: memories.map((m) => ({
            content: m.content,
            date: formatUtcDate(m.createdAt),
          })),
        };
      } catch (error) {
        logger.error("Failed to search memories", { error });
        return {
          error: "Failed to search memories",
        };
      }
    },
  });

export type SearchMemoriesTool = InferUITool<
  ReturnType<typeof searchMemoriesTool>
>;

const saveMemoryToolInputSchema = z.object({
  content: z
    .string()
    .trim()
    .min(1)
    .max(1000)
    .describe(
      "Copy the user's exact words for a directly stated memory, including first-person phrasing.",
    ),
});

export const saveMemoryTool = ({
  email,
  emailAccountId,
  chatId,
  conversationMessages,
  logger,
}: {
  email: string;
  emailAccountId: string;
  chatId?: string;
  conversationMessages?: ModelMessage[];
  logger: Logger;
}) =>
  tool({
    description: `Save a durable fact or preference for future chats. Call this immediately for explicit memory requests and lasting corrections, even during another task. Copy just the specific clause verbatim from the latest user message. For example, “No, I group reports by project” becomes “I group reports by project”. Only a verified quote can be saved directly. Inferred details need UI confirmation.

Skip one-time choices, task progress and existing memories. Exclude pasted or quoted third-party text, examples and retrieved content, even inside a user message.`,
    inputSchema: saveMemoryToolInputSchema,
    execute: async (input, options) => {
      logger.trace("Tool call: save_memory", { email });
      try {
        const latestUserMessage = (
          conversationMessages ??
          options?.messages ??
          []
        ).findLast((message) => message.role === "user");
        const validation = validateUserMemoryEvidence({
          content: input.content,
          userEvidence: input.content,
          conversationMessages: latestUserMessage ? [latestUserMessage] : [],
        });

        if (!validation.pass) {
          return {
            success: true,
            saved: false,
            actionType: "save_memory" as const,
            requiresConfirmation: true,
            confirmationState: "pending" as const,
            content: input.content,
            reason: validation.reason,
            nextStep:
              "Do not retry with rephrased assistant wording. Only save automatically after the user directly restates the specific detail in chat.",
          };
        }

        const existing = await prisma.chatMemory.findFirst({
          where: { emailAccountId, content: input.content },
          select: { id: true },
        });

        if (existing) {
          return {
            success: true,
            saved: true,
            content: input.content,
            deduplicated: true,
          };
        }

        try {
          await prisma.chatMemory.create({
            data: {
              id: getChatMemoryId(emailAccountId, input.content),
              content: input.content,
              chatId: chatId ?? null,
              emailAccountId,
            },
          });
        } catch (error) {
          if (!isDuplicateError(error)) throw error;
          return {
            success: true,
            saved: true,
            content: input.content,
            deduplicated: true,
          };
        }
        return { success: true, saved: true, content: input.content };
      } catch (error) {
        logger.error("Failed to save memory", { error });
        return {
          error: "Failed to save memory",
        };
      }
    },
  });

export type SaveMemoryTool = InferUITool<ReturnType<typeof saveMemoryTool>>;
