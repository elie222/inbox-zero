import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { BookingStatus } from "@/generated/prisma/enums";
import { deleteBookingLink } from "./manage";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");

describe("deleteBookingLink", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.bookingLink.findFirst.mockResolvedValue({ id: "link-1" } as never);
  });

  it("deletes the link with its bookings by default", async () => {
    await deleteBookingLink({ emailAccountId: "acc-1", id: "link-1" });

    expect(prisma.bookingLink.delete).toHaveBeenCalledWith({
      where: { id: "link-1" },
    });
    expect(prisma.bookingLink.deleteMany).not.toHaveBeenCalled();
  });

  it("deletes only a link without upcoming bookings when asked to keep them", async () => {
    prisma.bookingLink.deleteMany.mockResolvedValue({ count: 1 });

    await deleteBookingLink({
      emailAccountId: "acc-1",
      id: "link-1",
      keepUpcomingBookings: true,
    });

    expect(prisma.bookingLink.delete).not.toHaveBeenCalled();
    expect(prisma.bookingLink.deleteMany).toHaveBeenCalledWith({
      where: {
        id: "link-1",
        emailAccountId: "acc-1",
        bookings: {
          none: {
            status: {
              in: [
                BookingStatus.CONFIRMED,
                BookingStatus.PENDING_PROVIDER_EVENT,
              ],
            },
            endTime: { gt: expect.any(Date) },
          },
        },
      },
    });
  });

  it("refuses a link that still has upcoming bookings", async () => {
    prisma.bookingLink.deleteMany.mockResolvedValue({ count: 0 });

    await expect(
      deleteBookingLink({
        emailAccountId: "acc-1",
        id: "link-1",
        keepUpcomingBookings: true,
      }),
    ).rejects.toThrow("This booking link has upcoming bookings.");
    expect(prisma.bookingLink.delete).not.toHaveBeenCalled();
  });

  it("reports a link deleted meanwhile as not found", async () => {
    prisma.bookingLink.deleteMany.mockResolvedValue({ count: 0 });
    prisma.bookingLink.findFirst
      .mockResolvedValueOnce({ id: "link-1" } as never)
      .mockResolvedValueOnce(null);

    await expect(
      deleteBookingLink({
        emailAccountId: "acc-1",
        id: "link-1",
        keepUpcomingBookings: true,
      }),
    ).rejects.toThrow("Booking link not found");
  });
});
