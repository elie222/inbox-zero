import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import {
  createOrganizationAndInviteAction,
  handleInvitationAction,
  inviteMembersAction,
} from "@/utils/actions/organization";

import {
  createOrganizationAndInviteBody,
  MAX_BULK_INVITES,
} from "@/utils/actions/organization.validation";

const { mockEnv, mockSendOrganizationInvitation } = vi.hoisted(() => ({
  mockEnv: {
    AUTO_ENABLE_ORG_ANALYTICS: false,
  },
  mockSendOrganizationInvitation: vi.fn(),
}));

vi.mock("@/utils/prisma");
vi.mock("@/utils/auth", () => ({
  auth: vi.fn(async () => ({ user: { id: "u1", email: "test@test.com" } })),
}));
vi.mock("@/utils/organizations/invitations", () => ({
  sendOrganizationInvitation: mockSendOrganizationInvitation,
}));
vi.mock("@/env", async () => {
  const actual = await vi.importActual<typeof import("@/env")>("@/env");

  return {
    ...actual,
    env: {
      ...actual.env,
      get AUTO_ENABLE_ORG_ANALYTICS() {
        return mockEnv.AUTO_ENABLE_ORG_ANALYTICS;
      },
    },
  };
});

describe("createInvitationAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEnv.AUTO_ENABLE_ORG_ANALYTICS = false;
    mockSendOrganizationInvitation.mockResolvedValue(undefined);
    (prisma.emailAccount.findUnique as any).mockResolvedValue({
      email: "test@test.com",
      account: { userId: "u1", provider: "google" },
    });
  });

  it("enforces the same batch limit during onboarding", () => {
    const emails = Array.from(
      { length: MAX_BULK_INVITES },
      (_, i) => `member${i}@test.com`,
    );
    expect(createOrganizationAndInviteBody.safeParse({ emails }).success).toBe(
      true,
    );
    expect(
      createOrganizationAndInviteBody.safeParse({
        emails: [...emails, "extra@test.com"],
      }).success,
    ).toBe(false);
  });

  it("allows retries after rollback and skips existing pending onboarding invites", async () => {
    prisma.member.findFirst.mockResolvedValue(null);
    prisma.organization.findUnique.mockResolvedValue(null);
    prisma.organization.create.mockResolvedValue({ id: "org_1" } as never);
    prisma.invitation.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "other-tab" } as never);
    prisma.invitation.create
      .mockResolvedValueOnce({ id: "failed" } as never)
      .mockResolvedValueOnce({ id: "sent" } as never);
    mockSendOrganizationInvitation.mockRejectedValueOnce(
      new Error("delivery failed"),
    );

    const result = await createOrganizationAndInviteAction("ea_inviter", {
      emails: [
        "failed@test.com",
        "FAILED@test.com",
        "pending@test.com",
        "failed@test.com",
      ],
      userName: "Sam",
    });
    expect(result?.data).toEqual({
      organizationId: "org_1",
      results: [
        {
          email: "failed@test.com",
          success: false,
          error: "Failed to send email",
        },
        { email: "failed@test.com", success: true },
        { email: "pending@test.com", success: false, error: "Already invited" },
        { email: "failed@test.com", success: false, error: "Already invited" },
      ],
    });
    expect(prisma.invitation.delete).toHaveBeenCalledWith({
      where: { id: "failed" },
    });
    expect(mockSendOrganizationInvitation).toHaveBeenCalledTimes(2);
    expect(prisma.invitation.create).toHaveBeenCalledTimes(2);
    expect(prisma.invitation.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId: "org_1",
          email: "pending@test.com",
          status: "pending",
        },
      }),
    );
  });

  it("invites members using emailAccountId as inviterId and returns per-row results", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      id: "ea_inviter",
      email: "inviter@test.com",
      name: "Inviter",
      account: { userId: "u1", provider: "google" },
    } as any);
    prisma.member.findFirst.mockResolvedValueOnce({
      organizationId: "org_1",
      emailAccountId: "ea_inviter",
      role: "owner",
    } as any); // caller membership
    prisma.invitation.findMany.mockResolvedValue([] as any); // no existing
    prisma.invitation.create
      .mockResolvedValueOnce({ id: "inv_1" } as any)
      .mockResolvedValueOnce({ id: "inv_2" } as any);
    prisma.organization.findUnique.mockResolvedValue({ name: "Acme" } as any);

    const res = await inviteMembersAction({
      organizationId: "org_1",
      invitations: [
        { email: "user@test.com", role: "member" },
        { email: "second@test.com", role: "admin" },
      ],
    });

    expect(prisma.invitation.create).toHaveBeenCalledTimes(2);
    expect(prisma.invitation.create).toHaveBeenNthCalledWith(1, {
      data: expect.objectContaining({
        email: "user@test.com",
        role: "member",
        organizationId: "org_1",
        inviterId: "ea_inviter",
      }),
      select: { id: true },
    });
    expect(prisma.invitation.create).toHaveBeenNthCalledWith(2, {
      data: expect.objectContaining({
        email: "second@test.com",
        role: "admin",
        organizationId: "org_1",
      }),
      select: { id: true },
    });
    expect(res?.data).toEqual({
      results: [
        { email: "user@test.com", success: true },
        { email: "second@test.com", success: true },
      ],
    });
  });

  it("rejects invitations from organization members without admin access", async () => {
    prisma.member.findFirst.mockResolvedValueOnce({
      organizationId: "org_1",
      emailAccountId: "ea_inviter",
      role: "member",
    } as any);

    const res = await inviteMembersAction({
      organizationId: "org_1",
      invitations: [{ email: "user@test.com", role: "member" }],
    });

    expect(res?.serverError).toBe(
      "Only organization owners or admins can invite members.",
    );
    expect(prisma.invitation.create).not.toHaveBeenCalled();
    expect(mockSendOrganizationInvitation).not.toHaveBeenCalled();
  });

  it("rolls back the pending invitation when sending the email fails", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      id: "ea_inviter",
      email: "inviter@test.com",
      name: "Inviter",
      account: { userId: "u1", provider: "google" },
    } as any);
    prisma.member.findFirst.mockResolvedValueOnce({
      organizationId: "org_1",
      emailAccountId: "ea_inviter",
      role: "owner",
    } as any);
    prisma.invitation.findMany.mockResolvedValue([] as any);
    prisma.invitation.create
      .mockResolvedValueOnce({ id: "inv_failed" } as any)
      .mockResolvedValueOnce({ id: "inv_success" } as any);
    prisma.organization.findUnique.mockResolvedValue({ name: "Acme" } as any);
    mockSendOrganizationInvitation
      .mockRejectedValueOnce(new Error("email provider unavailable"))
      .mockResolvedValueOnce(undefined);

    const res = await inviteMembersAction({
      organizationId: "org_1",
      invitations: [
        { email: "failed@test.com", role: "member" },
        { email: "success@test.com", role: "admin" },
      ],
    });

    expect(prisma.invitation.create).toHaveBeenCalledTimes(2);
    expect(prisma.invitation.delete).toHaveBeenCalledWith({
      where: { id: "inv_failed" },
    });
    expect(mockSendOrganizationInvitation).toHaveBeenNthCalledWith(1, {
      email: "failed@test.com",
      invitationId: "inv_failed",
      inviterName: "Inviter",
      organizationName: "Acme",
    });
    expect(mockSendOrganizationInvitation).toHaveBeenNthCalledWith(2, {
      email: "success@test.com",
      invitationId: "inv_success",
      inviterName: "Inviter",
      organizationName: "Acme",
    });
    expect(res?.data).toEqual({
      results: [
        {
          email: "failed@test.com",
          success: false,
          error: "Failed to send email",
        },
        { email: "success@test.com", success: true },
      ],
    });
  });

  it("rejects duplicate emails in the same request without creating a second invitation", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      id: "ea_inviter",
      email: "inviter@test.com",
      name: "Inviter",
      account: { userId: "u1", provider: "google" },
    } as any);
    prisma.member.findFirst.mockResolvedValueOnce({
      organizationId: "org_1",
      emailAccountId: "ea_inviter",
      role: "owner",
    } as any);
    prisma.invitation.findMany.mockResolvedValue([] as any);
    prisma.invitation.create.mockResolvedValueOnce({ id: "inv_1" } as any);
    prisma.organization.findUnique.mockResolvedValue({ name: "Acme" } as any);

    const res = await inviteMembersAction({
      organizationId: "org_1",
      invitations: [
        { email: "Fresh@Test.com", role: "member" },
        { email: "fresh@test.com", role: "admin" },
      ],
    });

    expect(prisma.invitation.create).toHaveBeenCalledTimes(1);
    expect(prisma.invitation.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        email: "fresh@test.com",
        role: "member",
      }),
      select: { id: true },
    });
    expect(mockSendOrganizationInvitation).toHaveBeenCalledTimes(1);
    expect(res?.data).toEqual({
      results: [
        { email: "fresh@test.com", success: true },
        {
          email: "fresh@test.com",
          success: false,
          error: "Duplicate email",
        },
      ],
    });
  });

  it("flags already-invited emails without creating duplicates", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      id: "ea_inviter",
      email: "inviter@test.com",
      name: "Inviter",
      account: { userId: "u1", provider: "google" },
    } as any);
    prisma.member.findFirst.mockResolvedValueOnce({
      organizationId: "org_1",
      emailAccountId: "ea_inviter",
      role: "admin",
    } as any);
    prisma.invitation.findMany.mockResolvedValue([
      {
        id: "inv_existing",
        email: "existing@test.com",
        expiresAt: new Date(Date.now() + 1000 * 60 * 60),
      },
    ] as any);
    prisma.invitation.create.mockResolvedValueOnce({ id: "inv_2" } as any);
    prisma.organization.findUnique.mockResolvedValue({ name: "Acme" } as any);

    const res = await inviteMembersAction({
      organizationId: "org_1",
      invitations: [
        { email: "existing@test.com", role: "member" },
        { email: "fresh@test.com", role: "member" },
      ],
    });

    expect(prisma.invitation.create).toHaveBeenCalledTimes(1);
    expect(res?.data).toEqual({
      results: [
        {
          email: "existing@test.com",
          success: false,
          error: "Already invited",
        },
        { email: "fresh@test.com", success: true },
      ],
    });
  });

  it("replaces an expired pending invitation instead of reporting it as already invited", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      id: "ea_inviter",
      email: "inviter@test.com",
      name: "Inviter",
      account: { userId: "u1", provider: "google" },
    } as any);
    prisma.member.findFirst.mockResolvedValueOnce({
      organizationId: "org_1",
      emailAccountId: "ea_inviter",
      role: "owner",
    } as any);
    prisma.invitation.findMany.mockResolvedValue([
      {
        id: "inv_expired",
        email: "expired@test.com",
        expiresAt: new Date(Date.now() - 1000 * 60 * 60),
      },
    ] as any);
    prisma.invitation.create.mockResolvedValueOnce({ id: "inv_new" } as any);
    prisma.organization.findUnique.mockResolvedValue({ name: "Acme" } as any);

    const res = await inviteMembersAction({
      organizationId: "org_1",
      invitations: [{ email: "expired@test.com", role: "admin" }],
    });

    expect(prisma.invitation.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["inv_expired"] }, status: "pending" },
    });
    expect(prisma.invitation.create).toHaveBeenCalledTimes(1);
    expect(mockSendOrganizationInvitation).toHaveBeenCalledWith(
      expect.objectContaining({
        email: "expired@test.com",
        invitationId: "inv_new",
      }),
    );
    expect(res?.data).toEqual({
      results: [{ email: "expired@test.com", success: true }],
    });
  });

  it("tells the recipient when their invitation has expired", async () => {
    prisma.invitation.findUnique.mockResolvedValue({
      id: "inv_1",
      organizationId: "org_1",
      email: "user@test.com",
      role: "member",
      status: "pending",
      expiresAt: new Date(Date.now() - 1000 * 60 * 60),
    } as any);

    const res = await handleInvitationAction({ invitationId: "inv_1" } as any);

    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(prisma.invitation.update).not.toHaveBeenCalled();
    expect(prisma.member.create).not.toHaveBeenCalled();
    expect(res?.serverError).toBe(
      "This invitation has expired. Ask your organization admin to send a new one.",
    );
  });

  it("blocks non-owners from assigning the owner role", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      id: "ea_inviter",
      email: "inviter@test.com",
      name: "Inviter",
      account: { userId: "u1", provider: "google" },
    } as any);
    prisma.member.findFirst.mockResolvedValueOnce({
      organizationId: "org_1",
      emailAccountId: "ea_inviter",
      role: "admin",
    } as any);
    prisma.invitation.findMany.mockResolvedValue([] as any);
    prisma.organization.findUnique.mockResolvedValue({ name: "Acme" } as any);

    const res = await inviteMembersAction({
      organizationId: "org_1",
      invitations: [{ email: "boss@test.com", role: "owner" }],
    });

    expect(prisma.invitation.create).not.toHaveBeenCalled();
    expect(res?.data?.results[0]).toMatchObject({
      email: "boss@test.com",
      success: false,
    });
  });

  it("does not accept an invitation for an address the user does not own", async () => {
    prisma.invitation.findUnique.mockResolvedValue({
      id: "inv_1",
      organizationId: "org_1",
      email: "other@example.org",
      role: "member",
      status: "pending",
      expiresAt: new Date(Date.now() + 60_000),
      inviterId: "ea_inviter",
    });
    prisma.emailAccount.findFirst.mockResolvedValue(null);
    const result = await handleInvitationAction({ invitationId: "inv_1" });
    expect(result?.serverError).toBe(
      "You are not the recipient of the invitation",
    );
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(prisma.invitation.update).not.toHaveBeenCalled();
    expect(prisma.member.create).not.toHaveBeenCalled();
  });

  it("accepts invitation and creates member for recipient emailAccountId", async () => {
    prisma.invitation.findUnique.mockResolvedValue({
      id: "inv_1",
      organizationId: "org_1",
      email: "user@test.com",
      role: "member",
      status: "pending",
      expiresAt: new Date(Date.now() + 1000 * 60 * 60),
    } as any);
    prisma.emailAccount.findFirst.mockResolvedValue({ id: "ea_user" } as any);
    prisma.member.findUnique.mockResolvedValue(null);
    prisma.$queryRaw.mockResolvedValue([{ created: true }]);

    const res = await handleInvitationAction({ invitationId: "inv_1" });
    expect(prisma.invitation.findUnique).toHaveBeenCalledOnce();
    expect(prisma.emailAccount.findFirst).toHaveBeenCalledOnce();
    expect(res?.data).toMatchObject({
      organizationId: "org_1",
    });
  });
});
