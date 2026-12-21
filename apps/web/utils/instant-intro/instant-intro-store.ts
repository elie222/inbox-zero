import { normalizeInstantIntroText } from "@/utils/instant-intro/instant-intro";
import prisma from "@/utils/prisma";

/** Saves the account's Instant Intro line; empty or the default stores null. */
export async function setInstantIntroText({
  emailAccountId,
  text,
}: {
  emailAccountId: string;
  text: string | null;
}) {
  const instantIntroText = normalizeInstantIntroText(text);
  await prisma.emailAccount.update({
    where: { id: emailAccountId },
    data: { instantIntroText },
  });
  return instantIntroText;
}
