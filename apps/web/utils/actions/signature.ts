"use server";

import prisma from "@/utils/prisma";
import { actionClient } from "@/utils/actions/safe-action";
import {
  createSignatureBody,
  deleteSignatureBody,
  updateSignatureBody,
} from "@/utils/actions/signature.validation";
import { createEmailProvider } from "@/utils/email/provider";
import { findSentSignatures } from "@/utils/email/sent-signatures";
import {
  createSignature,
  deleteSignature,
  updateSignature,
} from "@/utils/email/signature-store";

export const createSignatureAction = actionClient
  .metadata({ name: "createSignature" })
  .inputSchema(createSignatureBody)
  .action(async ({ ctx: { emailAccountId }, parsedInput: { name, html } }) => {
    await createSignature({ emailAccountId, name, html });
  });

export const updateSignatureAction = actionClient
  .metadata({ name: "updateSignature" })
  .inputSchema(updateSignatureBody)
  .action(async ({ ctx: { emailAccountId }, parsedInput }) => {
    await updateSignature({ emailAccountId, ...parsedInput });
  });

export const deleteSignatureAction = actionClient
  .metadata({ name: "deleteSignature" })
  .inputSchema(deleteSignatureBody)
  .action(async ({ ctx: { emailAccountId }, parsedInput: { id } }) => {
    await deleteSignature({ emailAccountId, id });
  });

export const findSentSignaturesAction = actionClient
  .metadata({ name: "findSentSignatures" })
  .action(async ({ ctx: { emailAccountId, provider, logger } }) => {
    const [emailProvider, emailAccount] = await Promise.all([
      createEmailProvider({ emailAccountId, provider, logger }),
      prisma.emailAccount.findUnique({
        where: { id: emailAccountId },
        select: {
          signature: true,
          emailSignatures: { select: { html: true } },
        },
      }),
    ]);

    const signatures = await findSentSignatures({
      emailProvider,
      knownSignatures: [
        emailAccount?.signature ?? "",
        ...(emailAccount?.emailSignatures.map(({ html }) => html) ?? []),
      ],
    });

    return { signatures };
  });
