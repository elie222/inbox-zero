import prisma from "@/utils/prisma";
import { mapWithConcurrency } from "@/utils/async";

type CalendarMetadata = {
  calendarId?: string | null;
  name?: string | null;
  description?: string | null;
  timezone?: string | null;
  primary?: boolean | null;
};

export async function syncCalendarMetadata(
  connectionId: string,
  calendars: CalendarMetadata[],
) {
  const incoming = new Map<
    string,
    {
      name: string;
      primary: boolean;
      description?: string | null;
      timezone?: string | null;
    }
  >();
  for (const {
    calendarId,
    name,
    description,
    timezone,
    primary,
  } of calendars) {
    if (!calendarId) continue;
    // An omitted field leaves its previous value intact, while null clears it.
    incoming.set(calendarId, {
      ...incoming.get(calendarId),
      name: name || "Untitled Calendar",
      primary: primary ?? false,
      ...(description !== undefined && { description }),
      ...(timezone !== undefined && { timezone }),
    });
  }
  if (!incoming.size) return;
  const stored = await prisma.calendar.findMany({
    where: { connectionId },
    select: {
      calendarId: true,
      name: true,
      primary: true,
      description: true,
      timezone: true,
    },
  });
  const byId = new Map(
    stored.map((calendar) => [calendar.calendarId, calendar]),
  );
  await mapWithConcurrency([...incoming], 4, async ([calendarId, data]) => {
    const current = byId.get(calendarId);
    if (
      current &&
      current.name === data.name &&
      current.primary === data.primary &&
      (data.description === undefined ||
        current.description === data.description) &&
      (data.timezone === undefined || current.timezone === data.timezone)
    )
      return;
    await prisma.calendar.upsert({
      where: { connectionId_calendarId: { connectionId, calendarId } },
      update: data,
      create: { connectionId, calendarId, ...data, isEnabled: true },
    });
  });
}
