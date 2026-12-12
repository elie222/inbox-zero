"use server";

import type { Invitation } from "@/generated/prisma/client";
import { after } from "next/server";
import { actionClient, actionClientUser } from "@/utils/actions/safe-action";
import {
  createOrganizationBody,
  inviteMembersBody,
  removeMemberBody,
  updateMemberRoleBody,
  transferOwnershipBody,
  cancelInvitationBody,
  handleInvitationBody,
  updateAnalyticsConsentBody,
  createOrganizationAndInviteBody,
} from "@/utils/actions/organization.validation";
import prisma from "@/utils/prisma";
import { captureException, SafeError } from "@/utils/error";
import { getAuthorizedOrganizationAdminMembership } from "@/utils/organizations/access";
import { sendOrganizationInvitation } from "@/utils/organizations/invitations";
import {
  claimPendingPremiumInvite,
  removeFromPendingInvites,
  removeUserFromPremium,
} from "@/utils/premium/seats";
import { env } from "@/env";
import { slugify } from "@/utils/string";
import { posthogCaptureEvent } from "@/utils/posthog";
import { createScopedLogger } from "@/utils/logger";
import { prepareMemberRemovalNotifications } from "@/utils/team-comments/member-removal";
import {
  deleteMemberOrganizationRuleCopies,
  syncOrganizationRulesForNewMember,
} from "@/utils/organizations/rules";

export const createOrganizationAction = actionClient
  .metadata({ name: "createOrganization" })
  .inputSchema(createOrganizationBody)
  .action(async ({ ctx: { emailAccountId }, parsedInput: { name, slug } }) => {
    const existingMembership = await prisma.member.findFirst({
      where: { emailAccountId },
      select: { id: true },
    });

    if (existingMembership) {
      throw new SafeError(
        "You are already a member of an organization. You can only be part of one organization at a time.",
      );
    }

    const existingOrganization = await prisma.organization.findUnique({
      where: { slug },
      select: { id: true },
    });

    if (existingOrganization) {
      throw new SafeError(
        "An organization with this slug already exists. Please choose a different slug.",
      );
    }

    return createOrganizationWithOwner({ name, slug, emailAccountId });
  });

export const inviteMembersAction = actionClientUser
  .metadata({ name: "inviteMembers" })
  .inputSchema(inviteMembersBody)
  .action(
    async ({
      ctx: { userId },
      parsedInput: { invitations, organizationId },
    }) => {
      const inviterMember = await getAuthorizedOrganizationAdminMembership({
        organizationId,
        userId,
        unauthorizedMessage:
          "Only organization owners or admins can invite members.",
      });

      const [inviterEmailAccount, org] = await Promise.all([
        prisma.emailAccount.findUnique({
          where: { id: inviterMember.emailAccountId },
          select: { name: true, email: true },
        }),
        prisma.organization.findUnique({
          where: { id: inviterMember.organizationId },
          select: { name: true },
        }),
      ]);

      if (!inviterEmailAccount) {
        throw new SafeError("Email account not found.");
      }

      const inviterName = inviterEmailAccount.name || inviterEmailAccount.email;
      const organizationName = org?.name || "Your organization";

      const pendingInvitations = await prisma.invitation.findMany({
        where: {
          organizationId: inviterMember.organizationId,
          email: { in: invitations.map((i) => i.email) },
          status: "pending",
        },
        select: { id: true, email: true, expiresAt: true },
      });

      // Expired invitations are hidden from the members list, so they can't be
      // cancelled there. Clear them so the admin can send a fresh one.
      const now = new Date();
      const expiredInvitationIds = pendingInvitations
        .filter((i) => i.expiresAt <= now)
        .map((i) => i.id);
      if (expiredInvitationIds.length) {
        await prisma.invitation.deleteMany({
          where: { id: { in: expiredInvitationIds }, status: "pending" },
        });
      }

      const alreadyInvited = new Set(
        pendingInvitations.filter((i) => i.expiresAt > now).map((i) => i.email),
      );

      const results: { email: string; success: boolean; error?: string }[] = [];
      const seen = new Set<string>();

      for (const { email, role } of invitations) {
        if (seen.has(email)) {
          results.push({ email, success: false, error: "Duplicate email" });
          continue;
        }
        seen.add(email);

        if (role === "owner" && inviterMember.role !== "owner") {
          results.push({
            email,
            success: false,
            error: "Only owners can assign the owner role.",
          });
          continue;
        }

        if (alreadyInvited.has(email)) {
          results.push({ email, success: false, error: "Already invited" });
          continue;
        }

        const invitation = await prisma.invitation.create({
          data: {
            organizationId: inviterMember.organizationId,
            email,
            role,
            status: "pending",
            expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24 * 14), // 14 days
            inviterId: inviterMember.emailAccountId,
          },
          select: { id: true },
        });

        try {
          await sendOrganizationInvitation({
            email,
            organizationName,
            inviterName,
            invitationId: invitation.id,
          });
          results.push({ email, success: true });
        } catch {
          await prisma.invitation.delete({ where: { id: invitation.id } });
          results.push({
            email,
            success: false,
            error: "Failed to send email",
          });
        }
      }

      return { results };
    },
  );

export const handleInvitationAction = actionClientUser
  .metadata({ name: "handleInvitation" })
  .inputSchema(handleInvitationBody)
  .action(async ({ ctx: { userId }, parsedInput: { invitationId } }) => {
    const invitation = await prisma.invitation.findUnique({
      where: { id: invitationId },
    });

    if (!invitation) {
      throw new SafeError("Invitation not found", 404);
    }

    assertInvitationCanBeAccepted(invitation);

    const emailAccount = await prisma.emailAccount.findFirst({
      where: {
        user: { id: userId },
        email: { equals: invitation.email.trim(), mode: "insensitive" },
      },
      select: { id: true },
    });

    if (!emailAccount) {
      throw new SafeError("You are not the recipient of the invitation", 400);
    }

    const emailAccountId = emailAccount.id;

    await acceptInvitation({ emailAccountId, invitation });

    after(() =>
      posthogCaptureEvent(
        invitation.email,
        "organization_invitation_accepted",
        {
          organizationId: invitation.organizationId,
          role: invitation.role,
          inviterId: invitation.inviterId,
        },
      ),
    );

    return { organizationId: invitation.organizationId };
  });

async function acceptInvitation({
  emailAccountId,
  invitation,
}: {
  emailAccountId: string;
  invitation: Pick<Invitation, "id" | "role" | "organizationId" | "email">;
}) {
  const existingMembership = await prisma.member.findFirst({
    where: { emailAccountId },
    select: { organizationId: true },
  });

  if (
    existingMembership &&
    existingMembership.organizationId !== invitation.organizationId
  ) {
    throw new SafeError(
      "You are already a member of an organization. You can only be part of one organization at a time.",
    );
  }

  const markAccepted = prisma.invitation.update({
    where: {
      id: invitation.id,
      organizationId: invitation.organizationId,
      email: invitation.email,
      role: invitation.role,
      status: "pending",
      expiresAt: { gt: new Date() },
    },
    data: { status: "accepted" },
    select: { id: true },
  });

  if (existingMembership) {
    await markAccepted;
    return;
  }

  await prisma.$transaction([
    markAccepted,
    prisma.member.create({
      data: {
        emailAccountId,
        organizationId: invitation.organizationId,
        role: invitation.role ?? "member",
        allowOrgAdminAnalytics: env.AUTO_ENABLE_ORG_ANALYTICS,
      },
      select: { id: true },
    }),
  ]);

  // A sync failure must not block joining the organization, but it is surfaced
  // (logged + captured) so the team can recover the member's missing rule copies.
  const syncLogger = createScopedLogger("organizations/rules").with({
    emailAccountId,
    organizationId: invitation.organizationId,
  });
  try {
    await syncOrganizationRulesForNewMember({
      organizationId: invitation.organizationId,
      emailAccountId,
      logger: syncLogger,
    });
  } catch (error) {
    syncLogger.error("Failed to materialize org rules for new member", {
      error,
    });
    captureException(error, {
      emailAccountId,
      extra: {
        organizationId: invitation.organizationId,
        context: "syncOrganizationRulesForNewMember",
      },
    });
  }

  const premium = await getOrganizationPremium(invitation.organizationId);
  if (premium) {
    const emailAccount = await getUserFromEmailAccount(emailAccountId);
    if (emailAccount?.user) {
      await claimPendingPremiumInvite({
        premiumId: premium.id,
        visitorId: emailAccount.user.id,
        email: emailAccount.email,
      });
    }
  }
}

export const removeMemberAction = actionClientUser
  .metadata({ name: "removeMember" })
  .inputSchema(removeMemberBody)
  .action(async ({ ctx: { userId, logger }, parsedInput: { memberId } }) => {
    const { targetMember } = await authorizeMemberManagement({
      memberId,
      userId,
      action: "remove",
    });

    if (targetMember.role === "owner") {
      const ownerCount = await prisma.member.count({
        where: { organizationId: targetMember.organizationId, role: "owner" },
      });
      if (ownerCount === 1) {
        throw new SafeError(
          "Cannot remove the last remaining owner from the organization.",
        );
      }
    }

    const premium = await getOrganizationPremium(targetMember.organizationId);
    if (premium) {
      const emailAccount = await getUserFromEmailAccount(
        targetMember.emailAccountId,
      );
      if (emailAccount?.user) {
        await removeUserFromPremium({
          premiumId: premium.id,
          visitorId: emailAccount.user.id,
        });
      }
    }

    await deleteMemberOrganizationRuleCopies({
      emailAccountId: targetMember.emailAccountId,
      organizationId: targetMember.organizationId,
    });

    const notifyConversations = await prepareMemberRemovalNotifications(
      { id: memberId },
      logger,
    );
    await prisma.member.delete({ where: { id: memberId } });
    await notifyConversations();
  });

export const updateMemberRoleAction = actionClientUser
  .metadata({ name: "updateMemberRole" })
  .inputSchema(updateMemberRoleBody)
  .action(async ({ ctx: { userId }, parsedInput: { memberId, role } }) => {
    const { targetMember } = await authorizeMemberManagement({
      memberId,
      userId,
      action: "updateRole",
    });

    if (targetMember.role === role) {
      return { id: targetMember.id, role: targetMember.role };
    }

    return prisma.member.update({
      where: { id: memberId },
      data: { role },
      select: { id: true, role: true },
    });
  });

export const transferOwnershipAction = actionClientUser
  .metadata({ name: "transferOwnership" })
  .inputSchema(transferOwnershipBody)
  .action(
    async ({ ctx: { userId }, parsedInput: { organizationId, memberId } }) => {
      const targetMember = await prisma.member.findUnique({
        where: { id: memberId },
        select: {
          id: true,
          emailAccountId: true,
          organizationId: true,
          role: true,
        },
      });

      if (!targetMember || targetMember.organizationId !== organizationId) {
        throw new SafeError("Member not found.");
      }

      const callerMembership = await prisma.member.findFirst({
        where: {
          organizationId,
          role: "owner",
          emailAccount: { userId },
        },
        select: { id: true, emailAccountId: true },
      });

      if (!callerMembership) {
        throw new SafeError("Only organization owners can transfer ownership.");
      }

      if (targetMember.emailAccountId === callerMembership.emailAccountId) {
        throw new SafeError("You already own this organization.");
      }

      if (targetMember.role === "owner") {
        return { id: targetMember.id, role: targetMember.role };
      }

      await prisma.$transaction([
        prisma.member.update({
          where: { id: targetMember.id },
          data: { role: "owner" },
        }),
        prisma.member.update({
          where: { id: callerMembership.id },
          data: { role: "admin" },
        }),
      ]);

      return { id: targetMember.id, role: "owner" };
    },
  );

export const cancelInvitationAction = actionClientUser
  .metadata({ name: "cancelInvitation" })
  .inputSchema(cancelInvitationBody)
  .action(async ({ ctx: { userId }, parsedInput: { invitationId } }) => {
    const invitation = await prisma.invitation.findUnique({
      where: { id: invitationId },
      select: {
        id: true,
        organizationId: true,
        status: true,
        email: true,
      },
    });

    if (!invitation) {
      throw new SafeError("Invitation not found.");
    }

    if (invitation.status !== "pending") {
      throw new SafeError("Only pending invitations can be cancelled.");
    }

    await getAuthorizedOrganizationAdminMembership({
      organizationId: invitation.organizationId,
      userId,
      unauthorizedMessage:
        "Only organization owners or admins can cancel invitations.",
    });

    // Remove from premium pending invites
    const premium = await getOrganizationPremium(invitation.organizationId);
    if (premium) {
      await removeFromPendingInvites({
        email: invitation.email,
        premiumId: premium.id,
      });
    }

    const result = await prisma.invitation.deleteMany({
      where: { id: invitationId, status: "pending" },
    });
    if (result.count === 0) {
      throw new SafeError("Invitation no longer pending.");
    }
  });

async function getOrganizationPremium(organizationId: string) {
  if (env.NEXT_PUBLIC_BYPASS_PREMIUM_CHECKS) return;
  const owner = await prisma.member.findFirst({
    where: { organizationId, role: "owner" },
    select: {
      emailAccount: {
        select: {
          user: {
            select: {
              premium: {
                select: {
                  id: true,
                  pendingInvites: true,
                },
              },
            },
          },
        },
      },
    },
  });
  return owner?.emailAccount.user.premium;
}

async function getUserFromEmailAccount(emailAccountId: string) {
  const emailAccount = await prisma.emailAccount.findUnique({
    where: { id: emailAccountId },
    select: { email: true, user: { select: { id: true } } },
  });
  return emailAccount;
}

export const updateAnalyticsConsentAction = actionClient
  .metadata({ name: "updateAnalyticsConsent" })
  .inputSchema(updateAnalyticsConsentBody)
  .action(
    async ({
      ctx: { emailAccountId },
      parsedInput: { allowOrgAdminAnalytics },
    }) => {
      const member = await prisma.member.findFirst({
        where: { emailAccountId },
        select: { id: true },
      });

      if (!member) {
        throw new SafeError("You are not a member of any organization");
      }

      await prisma.member.update({
        where: { id: member.id },
        data: { allowOrgAdminAnalytics },
      });

      return { success: true };
    },
  );

export const createOrganizationAndInviteAction = actionClient
  .metadata({ name: "createOrganizationAndInvite" })
  .inputSchema(createOrganizationAndInviteBody)
  .action(
    async ({ ctx: { emailAccountId }, parsedInput: { emails, userName } }) => {
      const emailAccount = await prisma.emailAccount.findUnique({
        where: { id: emailAccountId },
        select: { id: true, email: true, name: true },
      });

      if (!emailAccount) {
        throw new SafeError("Email account not found");
      }

      const existingMembership = await prisma.member.findFirst({
        where: { emailAccountId },
        select: { id: true, organizationId: true, role: true },
      });

      if (existingMembership) {
        throw new SafeError(
          "You are already a member of an organization. Use the standard invite flow.",
        );
      }

      const firstName = (userName ?? emailAccount.name)?.split(" ")[0] || "My";
      const orgName = `${firstName}'s Organization`;
      const baseSlug = slugify(orgName);
      const slug = await generateUniqueSlug(baseSlug);

      const organization = await createOrganizationWithOwner({
        name: orgName,
        slug,
        emailAccountId,
      });

      const inviterName = emailAccount.name || emailAccount.email;
      const results: { email: string; success: boolean; error?: string }[] = [];

      for (const email of emails) {
        const existing = await prisma.invitation.findFirst({
          where: {
            organizationId: organization.id,
            email,
            status: "pending",
          },
        });

        if (existing) {
          results.push({ email, success: false, error: "Already invited" });
          continue;
        }

        const invitation = await prisma.invitation.create({
          data: {
            organizationId: organization.id,
            email,
            role: "member",
            status: "pending",
            expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24 * 14),
            inviterId: emailAccountId,
          },
        });

        try {
          await sendOrganizationInvitation({
            email,
            organizationName: orgName,
            inviterName,
            invitationId: invitation.id,
          });
          results.push({ email, success: true });
        } catch {
          await prisma.invitation.delete({ where: { id: invitation.id } });
          results.push({
            email,
            success: false,
            error: "Failed to send email",
          });
        }
      }

      return { organizationId: organization.id, results };
    },
  );

function createOrganizationWithOwner({
  name,
  slug,
  emailAccountId,
}: {
  name: string;
  slug: string;
  emailAccountId: string;
}) {
  return prisma.organization.create({
    data: {
      name,
      slug,
      members: {
        create: {
          emailAccountId,
          role: "owner",
          allowOrgAdminAnalytics: env.AUTO_ENABLE_ORG_ANALYTICS,
        },
      },
    },
    select: { id: true, name: true, slug: true, createdAt: true },
  });
}

function getRandomId(): string {
  return Math.random().toString(36).slice(2, 8);
}

async function generateUniqueSlug(baseSlug: string): Promise<string> {
  const maxAttempts = 3;
  let randomSuffix = "";
  let attempts = 0;

  let existingOrg = await prisma.organization.findUnique({
    where: { slug: baseSlug + randomSuffix },
  });

  while (existingOrg && attempts < maxAttempts) {
    randomSuffix = `-${getRandomId()}`;
    existingOrg = await prisma.organization.findUnique({
      where: { slug: baseSlug + randomSuffix },
    });
    attempts++;
  }

  if (existingOrg) {
    throw new Error("Failed to generate unique organization slug");
  }

  return baseSlug + randomSuffix;
}

async function authorizeMemberManagement({
  memberId,
  userId,
  action,
}: {
  memberId: string;
  userId: string;
  action: MemberManagementAction;
}) {
  const targetMember = await prisma.member.findUnique({
    where: { id: memberId },
    select: {
      id: true,
      emailAccountId: true,
      organizationId: true,
      role: true,
    },
  });

  if (!targetMember) {
    throw new SafeError("Member not found.");
  }

  const callerMembership = await getAuthorizedOrganizationAdminMembership({
    organizationId: targetMember.organizationId,
    userId,
    unauthorizedMessage: memberManagementUnauthorizedMessages[action],
  });

  if (targetMember.emailAccountId === callerMembership.emailAccountId) {
    throw new SafeError(memberManagementSelfActionMessages[action]);
  }

  if (targetMember.role === "owner") {
    if (action === "updateRole") {
      throw new SafeError("Organization owners cannot be reassigned.");
    }

    if (callerMembership.role !== "owner") {
      throw new SafeError("Only owners can remove other owners.");
    }
  }

  return { targetMember, callerMembership };
}

type MemberManagementAction = "remove" | "updateRole";

const memberManagementUnauthorizedMessages: Record<
  MemberManagementAction,
  string
> = {
  remove: "Only organization owners or admins can remove members.",
  updateRole: "Only organization owners or admins can update member roles.",
};

const memberManagementSelfActionMessages: Record<
  MemberManagementAction,
  string
> = {
  remove: "You cannot remove yourself from the organization.",
  updateRole: "You cannot change your own role.",
};

function assertInvitationCanBeAccepted(invitation: {
  status: string;
  expiresAt: Date;
}) {
  if (invitation.status !== "pending") {
    throw new SafeError("This invitation is no longer valid.", 400);
  }

  if (invitation.expiresAt <= new Date()) {
    throw new SafeError(
      "This invitation has expired. Ask your organization admin to send a new one.",
      400,
    );
  }
}
