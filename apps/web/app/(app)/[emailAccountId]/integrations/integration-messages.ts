import { msg } from "@lingui/core/macro";
import type { MessageDescriptor } from "@lingui/core";

// utils/mcp/integrations is server code, so the UI keeps translatable copies
// of the built-in integration descriptions here, keyed by integration name.
export const INTEGRATION_DESCRIPTION_MESSAGES: Partial<
  Record<string, MessageDescriptor>
> = {
  atomicmail: msg`Search and read email in AI agent inboxes`,
  pipedream: msg`Hundreds more apps`,
};
