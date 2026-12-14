import { Link, Section, Text } from "@react-email/components";
import type { ReactNode } from "react";

type BookingDetailsProps = {
  eventTitle: string;
  formattedTime: string;
  dateMonth?: string;
  dateDay?: string;
  dateWeekday?: string;
  timeRange?: string;
  timezoneLabel?: string;
};

export type GuestBookingDetailsProps = BookingDetailsProps & {
  cancelUrl: string;
  rescheduleUrl: string;
  hostName: string;
  location?: string | null;
  meetingLink?: string | null;
};

export type HostBookingDetailsProps = BookingDetailsProps & {
  guestName: string;
  guestEmail: string;
  location?: string | null;
};

export function GuestBookingDetails({
  hostName,
  meetingLink,
  location,
  cancelUrl,
  rescheduleUrl,
  children,
  ...details
}: GuestBookingDetailsProps & { children?: ReactNode }) {
  return (
    <>
      <BookingDetails
        {...details}
        eventTitle={`${details.eventTitle} with ${hostName}`}
      >
        {meetingLink || location ? (
          <Section className="px-6 py-3">
            {meetingLink ? (
              <Text className="m-0 mb-1 text-[13px] text-gray-700">
                Join meeting:{" "}
                <Link
                  href={meetingLink}
                  className="font-mono text-[12px] text-blue-600 underline"
                >
                  {meetingLink}
                </Link>
              </Text>
            ) : null}
            {location && !meetingLink ? (
              <Text className="m-0 text-[13px] text-gray-700">
                Location: <strong>{location}</strong>
              </Text>
            ) : null}
          </Section>
        ) : null}
      </BookingDetails>
      {children}
      <Section className="mb-6">
        {meetingLink ? (
          <Link
            href={meetingLink}
            className="mb-2 mr-2 inline-block rounded-md bg-gray-900 px-4 py-2 text-[13px] font-medium text-white no-underline"
          >
            Join meeting
          </Link>
        ) : null}
        <Link
          href={rescheduleUrl}
          className="mb-2 mr-2 inline-block rounded-md border border-gray-200 bg-white px-4 py-2 text-[13px] font-medium text-gray-700 no-underline"
        >
          Reschedule
        </Link>
        <Link
          href={cancelUrl}
          className="mb-2 mr-2 inline-block rounded-md border border-gray-200 bg-white px-4 py-2 text-[13px] font-medium text-gray-700 no-underline"
        >
          Cancel
        </Link>
      </Section>

      <Text className="m-0 mb-1 text-[14px] text-gray-700">See you soon,</Text>
      <Text className="m-0 text-[14px] font-medium text-gray-900">
        {hostName}
      </Text>
    </>
  );
}

export function HostBookingDetails({
  guestName,
  guestEmail,
  location,
  children,
  ...details
}: HostBookingDetailsProps & { children?: ReactNode }) {
  return (
    <>
      <BookingDetails {...details}>
        <Section className="px-6 py-3">
          <Text className="m-0 mb-1 text-[13px] text-gray-700">
            Guest: <strong>{guestName}</strong> ({guestEmail})
          </Text>
          {location ? (
            <Text className="m-0 text-[13px] text-gray-700">
              Location: <strong>{location}</strong>
            </Text>
          ) : null}
        </Section>
      </BookingDetails>
      {children}
    </>
  );
}

function BookingDetails({
  eventTitle,
  formattedTime,
  dateMonth,
  dateDay,
  dateWeekday,
  timeRange,
  timezoneLabel,
  children,
}: BookingDetailsProps & { children: ReactNode }) {
  return (
    <Section className="mb-5 overflow-hidden rounded-2xl border border-gray-200">
      <Section className="bg-[#FAFBFD] px-6 py-4">
        <table>
          <tr>
            {dateMonth && dateDay ? (
              <td className="pr-4">
                <Section className="w-[60px] rounded-xl border border-gray-200 bg-white py-1.5 text-center">
                  <Text className="m-0 text-[10px] font-semibold uppercase tracking-wider text-red-600">
                    {dateMonth}
                  </Text>
                  <Text className="m-0 text-[22px] font-semibold leading-none text-gray-900">
                    {dateDay}
                  </Text>
                  {dateWeekday ? (
                    <Text className="m-0 mt-1 text-[10px] text-gray-500">
                      {dateWeekday}
                    </Text>
                  ) : null}
                </Section>
              </td>
            ) : null}
            <td>
              <Text className="m-0 text-[16px] font-medium tracking-tight text-gray-900">
                {eventTitle}
              </Text>
              <Text className="m-0 mt-1 text-[13px] text-gray-600">
                {[timeRange, timezoneLabel].filter(Boolean).join(" · ") ||
                  formattedTime}
              </Text>
            </td>
          </tr>
        </table>
      </Section>

      {children}
    </Section>
  );
}

export function BookingNote({ label, note }: { label: string; note: string }) {
  return (
    <Section className="mb-6 rounded-r-lg border-l-[3px] border-blue-600 bg-[#FAFBFD] px-4 py-3">
      <Text className="m-0 text-[11px] font-semibold uppercase tracking-wider text-gray-500">
        {label}
      </Text>
      <Text className="m-0 mt-1 text-[13px] italic text-gray-900">
        "{note}"
      </Text>
    </Section>
  );
}
