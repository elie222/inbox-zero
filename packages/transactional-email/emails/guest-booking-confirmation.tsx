import { Section, Text } from "@react-email/components";
import { BookingEmailLayout } from "./components/booking-email-layout";
import {
  BookingNote,
  GuestBookingDetails,
  type GuestBookingDetailsProps,
} from "./components/booking-details";

export type GuestBookingConfirmationEmailProps = GuestBookingDetailsProps & {
  guestNote?: string | null;
  guestName: string;
};

export default function GuestBookingConfirmationEmail(
  props: GuestBookingConfirmationEmailProps,
) {
  const { guestName, formattedTime, hostName } = props;
  return (
    <BookingEmailLayout
      headline={`Your meeting with ${hostName} is confirmed`}
      subline={formattedTime}
    >
      <Section className="mb-6 rounded-lg border border-green-200 bg-green-50 px-4 py-3">
        <Text className="m-0 text-[13px] font-medium text-green-800">
          You're booked. A calendar invite has been added to your inbox.
        </Text>
      </Section>

      <Text className="mb-1 mt-0 text-[15px] text-gray-900">
        Hi {guestName},
      </Text>
      <Text className="m-0 mb-5 text-[15px] text-gray-900">
        Looking forward to our chat. Here are the details:
      </Text>

      <GuestBookingDetails {...props}>
        {props.guestNote ? (
          <BookingNote label="Your note" note={props.guestNote} />
        ) : null}
      </GuestBookingDetails>
    </BookingEmailLayout>
  );
}

GuestBookingConfirmationEmail.PreviewProps = {
  cancelUrl:
    "https://www.getinboxzero.com/book/cancel/example?token=test-token",
  rescheduleUrl:
    "https://www.getinboxzero.com/book/reschedule/example?token=test-token",
  eventTitle: "15 min intro",
  formattedTime: "Thu, Nov 12, 2026 · 10:00 AM",
  guestName: "Sarah Chen",
  hostName: "Elie",
  location: "Google Meet",
  dateMonth: "NOV",
  dateDay: "12",
  dateWeekday: "Thu",
  timeRange: "10:00 AM – 10:15 AM",
  timezoneLabel: "Asia/Jerusalem",
  guestNote:
    "Hey Elie, building a B2B email tool, would love to chat about your AI rules approach.",
  meetingLink: "https://meet.google.com/abc-defg-hij",
} satisfies GuestBookingConfirmationEmailProps;
