"use server";

import { actionClient } from "@/utils/actions/safe-action";
import {
  createSnippetBody,
  deleteSnippetBody,
  updateSnippetBody,
} from "@/utils/actions/snippet.validation";
import {
  createSnippet,
  deleteSnippet,
  updateSnippet,
} from "@/utils/snippets/snippet-store";

export const createSnippetAction = actionClient
  .metadata({ name: "createSnippet" })
  .inputSchema(createSnippetBody)
  .action(async ({ ctx: { emailAccountId }, parsedInput }) => {
    const snippet = await createSnippet({ emailAccountId, ...parsedInput });
    return { snippet };
  });

export const updateSnippetAction = actionClient
  .metadata({ name: "updateSnippet" })
  .inputSchema(updateSnippetBody)
  .action(async ({ ctx: { emailAccountId }, parsedInput }) => {
    await updateSnippet({ emailAccountId, ...parsedInput });
  });

export const deleteSnippetAction = actionClient
  .metadata({ name: "deleteSnippet" })
  .inputSchema(deleteSnippetBody)
  .action(async ({ ctx: { emailAccountId }, parsedInput: { id } }) => {
    await deleteSnippet({ emailAccountId, id });
  });
