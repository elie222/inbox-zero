import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import AcceptInvitationPage from "./page";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  redirect: vi.fn((url: string) => {
    throw new Error(`redirect:${url}`);
  }),
}));
vi.mock("@/utils/auth", () => ({ auth: mocks.auth }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("@/utils/prisma");
vi.mock("@/utils/i18n/server", () => ({ getLocale: async () => "en" }));
vi.mock("@/utils/actions/organization", () => ({
  handleInvitationAction: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("accept invitation page", () => {
  it("sends signed-out users to login and back to the invitation", async () => {
    mocks.auth.mockResolvedValue(null);

    await expect(
      AcceptInvitationPage({
        params: Promise.resolve({ invitationId: "invite-1" }),
      }),
    ).rejects.toThrow(
      "redirect:/login?next=%2Forganizations%2Finvitations%2Finvite-1%2Faccept",
    );
  });

  it("shows who sent the invitation only to the invited user", async () => {
    mocks.auth.mockResolvedValue({ user: { id: "user-1" } });
    prisma.invitation.findUnique.mockResolvedValue({
      email: "invitee@example.com",
      organization: { name: "Acme" },
      inviter: { email: "admin@acme.test" },
    } as never);
    const props = async () =>
      (
        await AcceptInvitationPage({
          params: Promise.resolve({ invitationId: "invite-1" }),
        })
      ).props.children.props;

    prisma.emailAccount.findFirst.mockResolvedValueOnce(null);
    expect((await props()).invitation).toBeUndefined();

    prisma.emailAccount.findFirst.mockResolvedValueOnce({
      id: "account-1",
    } as never);
    expect((await props()).invitation).toEqual({
      organizationName: "Acme",
      inviterEmail: "admin@acme.test",
    });
  });

  it("does not redirect signed-in users to login", async () => {
    mocks.auth.mockResolvedValue({ user: { id: "user-1" } });

    await AcceptInvitationPage({
      params: Promise.resolve({ invitationId: "invite-1" }),
    });

    expect(mocks.redirect).not.toHaveBeenCalled();
  });
});
