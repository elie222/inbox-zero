import prisma from "@/utils/prisma";

// The Channels page can unlink a mailbox without knowing its Teams DM identifier.
// Keep history with the mailbox that produced it whenever the active account changes.
export async function changeTeamsChatAccount({
  chatId,
  previousEmailAccountId,
  emailAccountId,
}: {
  chatId: string;
  previousEmailAccountId: string;
  emailAccountId: string;
}) {
  const [, freshChat] = await prisma.$transaction([
    prisma.chat.update({
      where: { id: chatId, emailAccountId: previousEmailAccountId },
      data: { id: `teams-archived-${crypto.randomUUID()}` },
      select: { id: true },
    }),
    prisma.chat.create({
      data: { id: chatId, emailAccountId },
      select: { id: true, emailAccountId: true, lastSeenRulesRevision: true },
    }),
  ]);
  return { ...freshChat, messages: [], compactions: [] };
}
