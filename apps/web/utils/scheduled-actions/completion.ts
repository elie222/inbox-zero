// A delayed success must not clear an immediate failure recorded in the meantime.
export const scheduledCompletion = {
  where: { status: "APPLYING" },
  data: { status: "APPLIED" },
} as const;
