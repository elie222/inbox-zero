import { createHash } from "node:crypto";
import { isDuplicateError } from "@/utils/prisma-helpers";
import prisma from "@/utils/prisma";

// All writers can race on the same account and quote.
export function getChatMemoryId(emailAccountId: string, content: string) {
  return createHash("sha256")
    .update(JSON.stringify([emailAccountId, content]))
    .digest("hex");
}

export async function saveChatMemory({
  emailAccountId,
  chatId,
  content,
}: {
  emailAccountId: string;
  chatId?: string;
  content: string;
}) {
  const existing = await prisma.chatMemory.findFirst({
    where: { emailAccountId, content },
    select: { id: true },
  });
  if (existing) return { deduplicated: true };
  try {
    await prisma.chatMemory.create({
      data: {
        id: getChatMemoryId(emailAccountId, content),
        emailAccountId,
        chatId: chatId ?? null,
        content,
      },
    });
    return {};
  } catch (error) {
    if (!isDuplicateError(error)) throw error;
    return { deduplicated: true };
  }
}

export async function saveExtractedChatMemories({
  emailAccountId,
  chatId,
  memories,
}: {
  emailAccountId: string;
  chatId: string;
  memories: { content: string }[];
}) {
  const contents = new Set(memories.map((memory) => memory.content));
  if (!contents.size) return;
  const existing = await prisma.chatMemory.findMany({
    where: { emailAccountId, content: { in: [...contents] } },
    select: { content: true },
  });
  for (const memory of existing) contents.delete(memory.content);
  if (!contents.size) return;
  await prisma.chatMemory.createMany({
    skipDuplicates: true,
    data: [...contents].map((content) => ({
      id: getChatMemoryId(emailAccountId, content),
      content,
      chatId,
      emailAccountId,
    })),
  });
}
