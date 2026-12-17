"use server";

import { actionClient } from "@/utils/actions/safe-action";
import { updateInstantIntroBody } from "@/utils/actions/instant-intro.validation";
import { setInstantIntroText } from "@/utils/instant-intro/instant-intro-store";

export const updateInstantIntroAction = actionClient
  .metadata({ name: "updateInstantIntro" })
  .inputSchema(updateInstantIntroBody)
  .action(async ({ ctx: { emailAccountId }, parsedInput: { text } }) => {
    const instantIntroText = await setInstantIntroText({
      emailAccountId,
      text,
    });
    return { instantIntroText };
  });
