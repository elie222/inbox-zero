import { createScopedLogger } from "@/utils/logger";

// Aggregate health signals must not inherit account or message identifiers.
export const mailHealthLogger = createScopedLogger("mail-health");
