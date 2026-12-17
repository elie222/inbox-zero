import prisma from "@/utils/prisma";
import { SafeError } from "@/utils/error";
import { isDuplicateError } from "@/utils/prisma-helpers";

export async function createSignature({
  emailAccountId,
  name,
  html,
}: {
  emailAccountId: string;
  name: string;
  html: string;
}) {
  try {
    return await prisma.emailSignature.create({
      data: { emailAccountId, name, html },
      select: { id: true, name: true, html: true },
    });
  } catch (error) {
    throw duplicateNameError(error, name);
  }
}

export async function updateSignature({
  emailAccountId,
  id,
  name,
  html,
}: {
  emailAccountId: string;
  id: string;
  name: string;
  html: string;
}) {
  try {
    const { count } = await prisma.emailSignature.updateMany({
      where: { emailAccountId, id },
      data: { name, html },
    });
    if (count === 0) throw new SafeError("Signature not found");
  } catch (error) {
    throw duplicateNameError(error, name);
  }
}

export async function deleteSignature({
  emailAccountId,
  id,
}: {
  emailAccountId: string;
  id: string;
}) {
  const { count } = await prisma.emailSignature.deleteMany({
    where: { emailAccountId, id },
  });
  if (count === 0) throw new SafeError("Signature not found");
}

function duplicateNameError(error: unknown, name: string) {
  return isDuplicateError(error, "name")
    ? new SafeError(`You already have a signature named ${name}.`)
    : error;
}
