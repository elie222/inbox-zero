import prisma from "@/utils/prisma";

// Retry complete batches from earlier conversations without merging their histories.
export async function getPendingTeamsMemoryChatId({
  emailAccountId,
  memoryScope,
  batchSize,
}: {
  emailAccountId: string;
  memoryScope: string;
  batchSize: number;
}) {
  const [batch] = await prisma.chatMessage.groupBy({
    by: ["chatId"],
    where: {
      role: "user",
      metadata: { path: ["pendingMemoryExtractionFor"], equals: memoryScope },
      chat: { emailAccountId, deletedAt: null },
    },
    having: { id: { _count: { gte: batchSize } } },
    orderBy: { _min: { createdAt: "asc" } },
    take: 1,
  });
  return batch?.chatId;
}
