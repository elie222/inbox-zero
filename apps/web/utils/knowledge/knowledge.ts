import prisma from "@/utils/prisma";
import { SafeError } from "@/utils/error";
import { isDuplicateError } from "@/utils/prisma-helpers";
import {
  KNOWLEDGE_BASIC_MAX_ITEMS,
  KNOWLEDGE_BASIC_MAX_CHARS,
} from "@/utils/config";
import { PremiumTier } from "@/generated/prisma/enums";
import { checkHasAccess } from "@/utils/premium/server";

export async function createKnowledge({
  emailAccountId,
  userId,
  title,
  content,
}: {
  emailAccountId: string;
  userId: string;
  title: string;
  content: string;
}) {
  const knowledgeCount = await prisma.knowledge.count({
    where: { emailAccountId },
  });

  if (
    knowledgeCount >= KNOWLEDGE_BASIC_MAX_ITEMS ||
    content.length > KNOWLEDGE_BASIC_MAX_CHARS
  ) {
    const hasAccess = await checkHasAccess({
      userId,
      minimumTier: PremiumTier.PLUS_MONTHLY,
    });

    if (!hasAccess) {
      throw new SafeError(
        `You can save up to ${KNOWLEDGE_BASIC_MAX_CHARS} characters and ${KNOWLEDGE_BASIC_MAX_ITEMS} item to your knowledge base. Upgrade to a higher tier to save unlimited content.`,
      );
    }
  }

  return prisma.knowledge
    .create({
      data: { title, content, emailAccountId },
    })
    .catch((error) => {
      throw duplicateTitleError(error, title);
    });
}

export async function updateKnowledge({
  emailAccountId,
  userId,
  id,
  title,
  content,
}: {
  emailAccountId: string;
  userId: string;
  id: string;
  /** Left out, the stored value stays. */
  title?: string;
  content?: string;
}) {
  if (content !== undefined && content.length > KNOWLEDGE_BASIC_MAX_CHARS) {
    const hasAccess = await checkHasAccess({
      userId,
      minimumTier: PremiumTier.PLUS_MONTHLY,
    });

    if (!hasAccess) {
      throw new SafeError(
        `You can save up to ${KNOWLEDGE_BASIC_MAX_CHARS} characters to your knowledge base. Upgrade to a higher tier to save unlimited content.`,
      );
    }
  }

  return prisma.knowledge
    .update({
      where: { id, emailAccountId },
      data: {
        ...(title !== undefined && { title }),
        ...(content !== undefined && { content }),
      },
    })
    .catch((error) => {
      throw title === undefined ? error : duplicateTitleError(error, title);
    });
}

function duplicateTitleError(error: unknown, title: string) {
  return isDuplicateError(error, "title")
    ? new SafeError(`You already have a knowledge entry called "${title}".`)
    : error;
}
