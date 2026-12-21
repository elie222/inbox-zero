import { z } from "zod";

export const blockSenderBody = z.object({
  /** An address ("Name <a@b.com>" works), a domain, or "@domain". */
  value: z.string().trim().min(1).max(320),
  kind: z.enum(["address", "domain"]),
});
export type BlockSenderBody = z.infer<typeof blockSenderBody>;

export const unblockSenderBody = z.object({ id: z.string().min(1).max(64) });
export type UnblockSenderBody = z.infer<typeof unblockSenderBody>;
