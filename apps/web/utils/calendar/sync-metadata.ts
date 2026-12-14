import prisma from "@/utils/prisma";
import { runWithBoundedConcurrency } from "@/utils/async";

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
  mode: "initial" | "refresh" = "refresh",
) {
  const incoming = new Map<
    string,
    {
      name?: string;
      primary?: boolean;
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
      ...(name !== undefined && { name: name || "Untitled Calendar" }),
      ...(primary !== undefined && { primary: primary ?? false }),
      ...(description !== undefined && { description }),
      ...(timezone !== undefined && { timezone }),
    });
  }
  if (!incoming.size) return;
  const rows = [...incoming].map(([calendarId, update]) => ({
    calendarId,
    update,
    create: {
      connectionId,
      calendarId,
      name: "Untitled Calendar",
      primary: false,
      isEnabled: true,
      ...update,
    },
  }));
  if (mode === "initial") {
    await prisma.calendar.createMany({
      data: rows.map((row) => row.create),
      skipDuplicates: true,
    });
    return;
  }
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
  await runWithBoundedConcurrency({
    items: rows,
    concurrency: 4,
    run: async ({ calendarId, update, create }) => {
      const current = byId.get(calendarId);
      if (
        current &&
        (Object.keys(update) as (keyof typeof update)[]).every(
          (key) => current[key] === update[key],
        )
      )
        return;
      await prisma.calendar.upsert({
        where: { connectionId_calendarId: { connectionId, calendarId } },
        update,
        create,
      });
    },
    onBatchComplete: (batch) => {
      for (const { result } of batch)
        if (result.status === "rejected") throw result.reason;
    },
  });
}
