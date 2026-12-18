import { z } from "zod";
import { INSTANT_INTRO_MAX_LENGTH } from "@/utils/instant-intro/instant-intro";

export const updateInstantIntroBody = z.object({
  // Empty goes back to the default line.
  text: z.string().trim().max(INSTANT_INTRO_MAX_LENGTH),
});
export type UpdateInstantIntroBody = z.infer<typeof updateInstantIntroBody>;
