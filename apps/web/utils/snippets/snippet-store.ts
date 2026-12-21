import type { PrismaClient } from "@/generated/prisma/client";
import prisma from "@/utils/prisma";
import { SafeError } from "@/utils/error";
import { isDuplicateError } from "@/utils/prisma-helpers";

/** The client or an open transaction, so a snippet and its files can be written together. */
export type SnippetDb = Pick<PrismaClient, "snippet">;

/** Subject and recipients a snippet brings into the draft. */
export type SnippetDefaults = {
  subject?: string | null;
  to?: string | null;
  cc?: string | null;
  bcc?: string | null;
};

export async function createSnippet({
  emailAccountId,
  content,
  shortcut,
  db = prisma,
  ...defaults
}: {
  emailAccountId: string;
  content: string;
  shortcut: string;
  db?: SnippetDb;
} & SnippetDefaults) {
  try {
    return await db.snippet.create({
      data: {
        content,
        emailAccountId,
        shortcut,
        ...snippetDefaultsData(defaults),
      },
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
  db = prisma,
  ...defaults
}: {
  emailAccountId: string;
  id: string;
  content: string;
  shortcut: string;
  db?: SnippetDb;
} & SnippetDefaults) {
  try {
    const { count } = await db.snippet.updateMany({
      where: { emailAccountId, id },
      data: { content, shortcut, ...snippetDefaultsData(defaults) },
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

/**
 * A field left out keeps its stored value; an empty one clears it.
 */
export function snippetDefaultsData(defaults: SnippetDefaults) {
  const data: Partial<Record<keyof SnippetDefaults, string | null>> = {};
  for (const key of ["subject", "to", "cc", "bcc"] as const) {
    const value = defaults[key];
    if (value === undefined) continue;
    data[key] = value?.trim() ? value.trim() : null;
  }
  return data;
}

function duplicateShortcutError(error: unknown, shortcut: string) {
  return isDuplicateError(error, "shortcut")
    ? new SafeError(`You already have a /${shortcut} snippet.`)
    : error;
}
