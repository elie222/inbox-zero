import prisma from "@/utils/prisma";
import { SafeError } from "@/utils/error";
import { isDuplicateError } from "@/utils/prisma-helpers";

export async function createSnippet({
  emailAccountId,
  content,
  shortcut,
}: {
  emailAccountId: string;
  content: string;
  shortcut: string;
}) {
  try {
    return await prisma.snippet.create({
      data: { content, emailAccountId, shortcut },
    });
  } catch (error) {
    throw duplicateShortcutError(error, shortcut);
  }
}

export async function updateSnippet({
  emailAccountId,
  id,
  content,
  shortcut,
}: {
  emailAccountId: string;
  id: string;
  content: string;
  shortcut: string;
}) {
  try {
    const { count } = await prisma.snippet.updateMany({
      where: { emailAccountId, id },
      data: { content, shortcut },
    });
    if (count === 0) throw new SafeError("Snippet not found");
  } catch (error) {
    throw duplicateShortcutError(error, shortcut);
  }
}

export async function deleteSnippet({
  emailAccountId,
  id,
}: {
  emailAccountId: string;
  id: string;
}) {
  const { count } = await prisma.snippet.deleteMany({
    where: { emailAccountId, id },
  });
  if (count === 0) throw new SafeError("Snippet not found");
}

function duplicateShortcutError(error: unknown, shortcut: string) {
  return isDuplicateError(error, "shortcut")
    ? new SafeError(`You already have a /${shortcut} snippet.`)
    : error;
}
