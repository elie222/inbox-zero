import { createHash } from "node:crypto";
import { isDuplicateError, isNotFoundError } from "@/utils/prisma-helpers";
import type { Prisma } from "@/generated/prisma/client";
import prisma from "@/utils/prisma";

// The first chat owns the memory. Repeated mentions must not silently
// preserve a preference after the user deletes its source chat.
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
    await writeMemory(
      chatId,
      prisma.chatMemory.create({
        data: {
          id: getChatMemoryId(emailAccountId, content),
          emailAccountId,
          chatId: chatId ?? null,
          content,
        },
      }),
    );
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
  sourceMessageId,
}: {
  emailAccountId: string;
  chatId: string;
  memories: { content: string }[];
  sourceMessageId?: string;
}) {
  const contents = new Set(memories.map((memory) => memory.content));
  if (!contents.size) return;
  const existing = await prisma.chatMemory.findMany({
    where: { emailAccountId, content: { in: [...contents] } },
    select: { content: true },
  });
  for (const memory of existing) contents.delete(memory.content);
  if (!contents.size) return;
  try {
    await persist(chatId);
  } catch (error) {
    if (!sourceMessageId || !isNotFoundError(error)) throw error;
    // A disconnect can move the source messages while extraction is in flight.
    const source = await prisma.chatMessage.findUnique({
      where: { id: sourceMessageId },
      select: { chatId: true },
    });
    if (!source || source.chatId === chatId) throw error;
    await persist(source.chatId);
  }

  function persist(targetChatId: string) {
    return writeMemory(
      targetChatId,
      prisma.chatMemory.createMany({
        skipDuplicates: true,
        data: [...contents].map((content) => ({
          id: getChatMemoryId(emailAccountId, content),
          content,
          chatId: targetChatId,
          emailAccountId,
        })),
      }),
      sourceMessageId,
    );
  }
}

// Lock before checking deletion. A concurrent delete either redacts this write
// afterwards or commits first, in which case the guard rolls back the write.
async function writeMemory(
  chatId: string | undefined,
  write: Prisma.PrismaPromise<unknown>,
  sourceMessageId?: string,
) {
  if (!chatId) return await write;
  await prisma.$transaction([
    prisma.$queryRaw`SELECT "id" FROM "Chat" WHERE "id" = ${chatId} FOR UPDATE`,
    prisma.chat.findUniqueOrThrow({
      where: {
        id: chatId,
        deletedAt: null,
        ...(sourceMessageId && { messages: { some: { id: sourceMessageId } } }),
      },
      select: { id: true },
    }),
    write,
  ]);
}
