import { createHash } from "node:crypto";
import { isDuplicateError } from "@/utils/prisma-helpers";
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
  await writeMemory(
    chatId,
    prisma.chatMemory.createMany({
      skipDuplicates: true,
      data: [...contents].map((content) => ({
        id: getChatMemoryId(emailAccountId, content),
        content,
        chatId,
        emailAccountId,
      })),
    }),
  );
}

// Lock before checking deletion. A concurrent delete either redacts this write
// afterwards or commits first, in which case the guard rolls back the write.
async function writeMemory(
  chatId: string | undefined,
  write: Prisma.PrismaPromise<unknown>,
) {
  if (!chatId) return await write;
  await prisma.$transaction([
    prisma.$queryRaw`SELECT "id" FROM "Chat" WHERE "id" = ${chatId} FOR UPDATE`,
    prisma.chat.findUniqueOrThrow({
      where: { id: chatId, deletedAt: null },
      select: { id: true },
    }),
    write,
  ]);
}
