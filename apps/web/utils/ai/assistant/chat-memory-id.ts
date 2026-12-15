import { createHash } from "node:crypto";

// Direct saves and DM extraction can race on the same account and quote.
export function getChatMemoryId(emailAccountId: string, content: string) {
  return createHash("sha256")
    .update(JSON.stringify([emailAccountId, content]))
    .digest("hex");
}
