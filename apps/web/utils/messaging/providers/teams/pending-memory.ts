import prisma from "@/utils/prisma";

// Detached conversations cannot accumulate more messages to complete a batch.
export async function getPendingTeamsMemoryChatId({
  emailAccountId,
  memoryScope,
  batchSize,
}: {
  emailAccountId: string;
  memoryScope: string;
  batchSize: number;
}) {
  // Keep the literal predicate aligned with the partial index for prepared queries.
  const [batch] = await prisma.$queryRaw<{ chatId: string }[]>`
    SELECT m."chatId"
    FROM "ChatMessage" m
    JOIN "Chat" c ON c."id" = m."chatId"
    WHERE m."role" = 'user'
      AND m."metadata" ->> 'pendingMemoryExtractionFor' LIKE 'teams:%'
      AND m."metadata" ->> 'pendingMemoryExtractionFor' = ${memoryScope}
      AND c."emailAccountId" = ${emailAccountId}
      AND c."deletedAt" IS NULL
    GROUP BY m."chatId"
    HAVING COUNT(*) >= ${batchSize} OR BOOL_AND(c."teamsThreadId" IS NULL)
    ORDER BY BOOL_OR(c."teamsThreadId" IS NOT NULL) DESC,
             (COUNT(*) >= ${batchSize}) DESC,
             MIN(m."createdAt"), m."chatId"
    LIMIT 1
  `;
  return batch?.chatId;
}
