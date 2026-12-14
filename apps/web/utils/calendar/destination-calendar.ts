// A link without a fixed destination follows the primary enabled calendar.
// Break ties consistently even when a sync created several calendars at once.
export function destinationCalendarQuery(
  emailAccountId: string,
  destinationCalendarId?: string | null,
) {
  return {
    where: {
      ...(destinationCalendarId ? { id: destinationCalendarId } : {}),
      isEnabled: true,
      connection: { emailAccountId, isConnected: true },
    },
    orderBy: [
      { primary: "desc" as const },
      { createdAt: "asc" as const },
      { id: "asc" as const },
    ],
  };
}
