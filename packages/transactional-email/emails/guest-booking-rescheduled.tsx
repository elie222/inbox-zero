import { Section, Text } from "@react-email/components";
import { BookingEmailLayout } from "./components/booking-email-layout";
import {
  GuestBookingDetails,
  type GuestBookingDetailsProps,
} from "./components/booking-details";

export type GuestBookingRescheduledEmailProps = GuestBookingDetailsProps & {
  previousFormattedTime: string;
  guestName: string;
};

export default function GuestBookingRescheduledEmail(
  props: GuestBookingRescheduledEmailProps,
) {
  const { guestName, formattedTime, hostName, previousFormattedTime } = props;
  return (
    <BookingEmailLayout
      headline={`Your meeting with ${hostName} was rescheduled`}
      subline={formattedTime}
    >
      <Section className="mb-6 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3">
        <Text className="m-0 text-[13px] font-medium text-amber-800">
          Your meeting has moved. An updated calendar invite is on its way.
        </Text>
        <Text className="m-0 mt-1 text-[12px] text-amber-700">
          Previously: {previousFormattedTime}
        </Text>
      </Section>

      <Text className="mb-1 mt-0 text-[15px] text-gray-900">
        Hi {guestName},
      </Text>
      <Text className="m-0 mb-5 text-[15px] text-gray-900">
        Here are the new details:
      </Text>

      <GuestBookingDetails {...props} />
    </BookingEmailLayout>
  );
}

GuestBookingRescheduledEmail.PreviewProps = {
  cancelUrl:
    "https://www.getinboxzero.com/book/cancel/example?token=test-token",
  rescheduleUrl:
    "https://www.getinboxzero.com/book/reschedule/example?token=test-token",
  eventTitle: "15 min intro",
  formattedTime: "Fri, Nov 13, 2026 · 10:00 AM",
  previousFormattedTime: "Thu, Nov 12, 2026 · 10:00 AM",
  guestName: "Sarah Chen",
  hostName: "Elie",
  location: "Google Meet",
  dateMonth: "NOV",
  dateDay: "13",
  dateWeekday: "Fri",
  timeRange: "10:00 AM – 10:15 AM",
  timezoneLabel: "Asia/Jerusalem",
  meetingLink: "https://meet.google.com/abc-defg-hij",
} satisfies GuestBookingRescheduledEmailProps;
