import { NextResponse } from "next/server";
import prisma from "@/utils/prisma";
import { withEmailAccount } from "@/utils/middleware";

export type GetOrganizationMembershipResponse = Awaited<
  ReturnType<typeof getData>
>;

export const GET = withEmailAccount(
  "user/organization-membership",
  async (request) => {
    const { emailAccountId, email } = request.auth;

    const result = await getData({ emailAccountId, email });
    return NextResponse.json(result);
  },
);

async function getData({
  emailAccountId,
  email,
}: {
  emailAccountId: string;
  email: string;
}) {
  const [emailAccount, hasPendingInvitation, membership] = await Promise.all([
    prisma.emailAccount.findUnique({
      where: { id: emailAccountId },
      select: { name: true },
    }),
    email
      ? prisma.invitation.findFirst({
          where: {
            email: { equals: email, mode: "insensitive" },
            status: "pending",
            expiresAt: { gt: new Date() },
          },
          select: { id: true },
        })
      : null,
    prisma.member.findFirst({
      where: { emailAccountId },
      select: {
        role: true,
        organizationId: true,
        allowOrgAdminAnalytics: true,
        organization: {
          select: {
            name: true,
            _count: {
              select: {
                members: true,
                invitations: true,
              },
            },
          },
        },
      },
    }),
  ]);

  if (!membership) {
    return {
      organizationId: null,
      organizationName: null,
      role: null,
      isOwner: false,
      memberCount: 0,
      pendingInvitationCount: 0,
      allowOrgAdminAnalytics: false,
      hasPendingInvitationToOrg: !!hasPendingInvitation,
      userName: emailAccount?.name ?? null,
    };
  }

  return {
    organizationId: membership.organizationId,
    organizationName: membership.organization.name,
    role: membership.role,
    isOwner: membership.role === "owner",
    memberCount: membership.organization._count.members,
    pendingInvitationCount: membership.organization._count.invitations,
    allowOrgAdminAnalytics: membership.allowOrgAdminAnalytics,
    hasPendingInvitationToOrg: false,
    userName: emailAccount?.name ?? null,
  };
}
