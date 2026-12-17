import { destinationCalendarQuery } from "@/utils/calendar/destination-calendar";
import { SafeError } from "@/utils/error";
import type {
  CreateBookingLinkBody,
  UpdateBookingAvailabilityBody,
  UpdateBookingLinkActionBody,
  UpdateDefaultAvailabilityBody,
} from "@/utils/actions/booking.validation";
import { getSlotIntervalMinutes } from "@/utils/booking/policy";
import prisma from "@/utils/prisma";
import {
  BookingLinkLocationType,
  BookingStatus,
} from "@/generated/prisma/enums";
import {
  getProviderVideoLocationType,
  isProviderVideoLocationType,
} from "@/utils/booking/location";

// Shared by the booking server actions and the MCP booking tools.

export async function createBookingLink({
  emailAccountId,
  input,
}: {
  emailAccountId: string;
  input: CreateBookingLinkBody;
}) {
  await assertNoBookingLinkForAccount({ emailAccountId });
  await assertBookingLinkSlugAvailable({ slug: input.slug });

  const destinationCalendar = await getOwnedDestinationCalendar({
    emailAccountId,
    destinationCalendarId: input.destinationCalendarId,
  });
  if (!destinationCalendar) {
    throw new SafeError("Connect your calendar to create a booking link");
  }

  const durationMinutes = input.durationMinutes;
  const slotIntervalMinutes = getSlotIntervalMinutes(durationMinutes);
  const defaultLocationType =
    getProviderVideoLocationType(destinationCalendar.provider) ??
    BookingLinkLocationType.CUSTOM;
  const locationType = input.videoEnabled
    ? defaultLocationType
    : BookingLinkLocationType.CUSTOM;
  const defaultAvailabilitySchedule =
    await prisma.availabilitySchedule.findFirst({
      where: { emailAccountId, isDefault: true },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });

  const bookingLink = await prisma.bookingLink.create({
    data: {
      title: input.title,
      slug: input.slug,
      description: emptyToNull(input.description),
      durationMinutes,
      slotIntervalMinutes,
      locationType,
      emailAccount: { connect: { id: emailAccountId } },
      destinationCalendar: { connect: { id: destinationCalendar.id } },
      availabilitySchedule: defaultAvailabilitySchedule
        ? { connect: { id: defaultAvailabilitySchedule.id } }
        : {
            create: {
              name: "Default availability",
              isDefault: true,
              emailAccount: { connect: { id: emailAccountId } },
              windows: {
                create: getDefaultWindows(),
              },
            },
          },
    },
    select: { id: true },
  });

  return { id: bookingLink.id };
}

export async function updateBookingLink({
  emailAccountId,
  input,
}: {
  emailAccountId: string;
  input: UpdateBookingLinkActionBody;
}) {
  const bookingLink = await ensureBookingLinkOwner({
    emailAccountId,
    bookingLinkId: input.id,
  });

  if (input.slug) {
    await assertBookingLinkSlugAvailable({
      bookingLinkId: input.id,
      slug: input.slug,
    });
  }

  const destinationCalendarId =
    input.destinationCalendarId === undefined
      ? undefined
      : await getOwnedDestinationCalendar({
          emailAccountId,
          destinationCalendarId: input.destinationCalendarId,
        });
  let destinationCalendarProvider =
    destinationCalendarId === undefined
      ? bookingLink.destinationCalendar?.connection.provider
      : destinationCalendarId?.provider;
  if (
    destinationCalendarId === undefined &&
    !bookingLink.destinationCalendar &&
    input.locationType &&
    isProviderVideoLocationType(input.locationType)
  ) {
    destinationCalendarProvider = (
      await getOwnedDestinationCalendar({ emailAccountId })
    )?.provider;
  }
  const locationType = getUpdatedLocationType({
    currentLocationType: bookingLink.locationType,
    requestedLocationType: input.locationType,
    destinationCalendarProvider,
    destinationCalendarChanged: destinationCalendarId !== undefined,
  });

  await prisma.bookingLink.update({
    where: { id: input.id },
    data: {
      title: input.title,
      slug: input.slug,
      description:
        input.description === undefined
          ? undefined
          : emptyToNull(input.description),
      isActive: input.isActive,
      durationMinutes: input.durationMinutes,
      slotIntervalMinutes:
        input.durationMinutes === undefined
          ? undefined
          : getSlotIntervalMinutes(input.durationMinutes),
      locationType,
      locationValue:
        locationType && isProviderVideoLocationType(locationType)
          ? null
          : input.locationValue === undefined
            ? undefined
            : emptyToNull(input.locationValue),
      minimumNoticeMinutes: input.minimumNoticeMinutes,
      maxDaysAhead: input.maxDaysAhead,
      ...(destinationCalendarId === undefined
        ? {}
        : { destinationCalendarId: destinationCalendarId?.id ?? null }),
    },
  });

  return { success: true };
}

export async function deleteBookingLink({
  emailAccountId,
  id,
  keepUpcomingBookings,
}: {
  emailAccountId: string;
  id: string;
  /** Refuse while the link has bookings still to come. Deleting the link
   * deletes its bookings, and their guests' cancel and reschedule links need
   * them. */
  keepUpcomingBookings?: boolean;
}) {
  await ensureBookingLinkOwner({ emailAccountId, bookingLinkId: id });

  if (!keepUpcomingBookings) {
    await prisma.bookingLink.delete({ where: { id } });
    return { success: true };
  }

  // One statement, so a booking made after a separate check could not be
  // deleted with the link.
  const { count } = await prisma.bookingLink.deleteMany({
    where: {
      id,
      emailAccountId,
      bookings: {
        none: {
          status: {
            in: [BookingStatus.CONFIRMED, BookingStatus.PENDING_PROVIDER_EVENT],
          },
          endTime: { gt: new Date() },
        },
      },
    },
  });
  if (!count) {
    await ensureBookingLinkOwner({ emailAccountId, bookingLinkId: id });
    throw new SafeError(
      "This booking link has upcoming bookings. Deleting it would delete them, and their guests could no longer cancel or reschedule. Turn the link off instead.",
    );
  }

  return { success: true };
}

export async function updateBookingAvailability({
  emailAccountId,
  input,
}: {
  emailAccountId: string;
  input: UpdateBookingAvailabilityBody;
}) {
  const bookingLink = await ensureBookingLinkOwner({
    emailAccountId,
    bookingLinkId: input.bookingLinkId,
  });

  // One transaction: if the link is deleted meanwhile, its notice update fails
  // and the hours change, which may be the default schedule's, is undone too.
  await prisma.$transaction([
    prisma.availabilitySchedule.update({
      where: { id: bookingLink.availabilityScheduleId },
      data: {
        windows: {
          deleteMany: {},
          create: input.windows,
        },
      },
    }),
    prisma.bookingLink.update({
      where: { id: input.bookingLinkId },
      data: {
        minimumNoticeMinutes: input.minimumNoticeMinutes,
      },
    }),
  ]);

  return { success: true };
}

export async function updateDefaultAvailability({
  emailAccountId,
  input,
}: {
  emailAccountId: string;
  input: UpdateDefaultAvailabilityBody;
}) {
  const existingSchedule = await prisma.availabilitySchedule.findFirst({
    where: { emailAccountId, isDefault: true },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });

  if (existingSchedule) {
    await prisma.availabilitySchedule.update({
      where: { id: existingSchedule.id },
      data: {
        windows: {
          deleteMany: {},
          create: input.windows,
        },
      },
    });
  } else {
    await prisma.availabilitySchedule.create({
      data: {
        name: "Default availability",
        isDefault: true,
        emailAccount: { connect: { id: emailAccountId } },
        windows: { create: input.windows },
      },
    });
  }

  return { success: true };
}

async function ensureBookingLinkOwner({
  emailAccountId,
  bookingLinkId,
}: {
  emailAccountId: string;
  bookingLinkId: string;
}) {
  const bookingLink = await prisma.bookingLink.findFirst({
    where: { id: bookingLinkId, emailAccountId },
    select: {
      id: true,
      availabilityScheduleId: true,
      locationType: true,
      destinationCalendar: {
        select: {
          connection: {
            select: { provider: true },
          },
        },
      },
    },
  });

  if (!bookingLink) throw new SafeError("Booking link not found");

  return bookingLink;
}

async function assertNoBookingLinkForAccount({
  emailAccountId,
}: {
  emailAccountId: string;
}) {
  const existingLink = await prisma.bookingLink.findFirst({
    where: { emailAccountId },
    select: { id: true },
  });

  if (existingLink) {
    throw new SafeError("Booking link already exists");
  }
}

async function getOwnedDestinationCalendar({
  emailAccountId,
  destinationCalendarId,
}: {
  emailAccountId: string;
  destinationCalendarId?: string | null;
}) {
  const calendar = await prisma.calendar.findFirst({
    ...destinationCalendarQuery(emailAccountId, destinationCalendarId),
    select: { id: true, connection: { select: { provider: true } } },
  });
  if (!calendar) {
    if (destinationCalendarId)
      throw new SafeError("Destination calendar not found");
    return null;
  }
  return { id: calendar.id, provider: calendar.connection.provider };
}

async function assertBookingLinkSlugAvailable({
  bookingLinkId,
  slug,
}: {
  bookingLinkId?: string;
  slug: string;
}) {
  const conflictingLink = await prisma.bookingLink.findFirst({
    where: {
      ...(bookingLinkId ? { id: { not: bookingLinkId } } : {}),
      slug,
    },
    select: { id: true },
  });

  if (conflictingLink) {
    throw new SafeError("Booking link slug is already in use");
  }
}

function getUpdatedLocationType({
  currentLocationType,
  requestedLocationType,
  destinationCalendarProvider,
  destinationCalendarChanged,
}: {
  currentLocationType: BookingLinkLocationType;
  requestedLocationType?: BookingLinkLocationType;
  destinationCalendarProvider?: string | null;
  destinationCalendarChanged: boolean;
}) {
  const locationType = requestedLocationType ?? currentLocationType;

  if (!isProviderVideoLocationType(locationType)) {
    return requestedLocationType;
  }

  if (!requestedLocationType && !destinationCalendarChanged) {
    return;
  }

  return (
    getProviderVideoLocationType(destinationCalendarProvider) ??
    BookingLinkLocationType.CUSTOM
  );
}

function getDefaultWindows() {
  return [1, 2, 3, 4, 5].map((weekday) => ({
    weekday,
    startMinutes: 9 * 60,
    endMinutes: 17 * 60,
  }));
}

function emptyToNull(value?: string | null) {
  return value?.trim() ? value.trim() : null;
}
