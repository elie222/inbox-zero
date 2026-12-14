import useSWR from "swr";
import type { GetBookingLinksResponse } from "@/app/api/user/booking-links/route";

export const bookingLinksKey = "/api/user/booking-links";

export function useBookingLinks() {
  return useSWR<GetBookingLinksResponse>(bookingLinksKey);
}
