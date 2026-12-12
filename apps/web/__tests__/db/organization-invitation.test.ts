import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { SafeError } from "@/utils/error";
import prisma from "@/utils/prisma";
import { acceptOrganizationInvitation } from "@/utils/organizations/accept-invitation";

const userId = "invitation-db-user";
const emailAccountId = "invitation-db-account";
const invitation = {
  id: "invitation-db-invite",
  organizationId: "invitation-db-org",
  email: "Guest@example.org",
  role: "admin",
};
const input = { userId, emailAccountId, invitation };

describe.skipIf(!process.env.RUN_DB_TESTS)(
  "organization invitation acceptance",
  () => {
    beforeEach(async () => {
      await cleanup();
      await prisma.user.create({
        data: { id: userId, email: "guest@example.org" },
      });
      const account = await prisma.account.create({
        data: { userId, provider: "google", providerAccountId: emailAccountId },
      });
      await prisma.emailAccount.create({
        data: {
          id: emailAccountId,
          accountId: account.id,
          userId,
          email: "guest@example.org",
        },
      });
      await prisma.organization.create({
        data: {
          id: invitation.organizationId,
          name: "Test",
          slug: invitation.organizationId,
        },
      });
      await prisma.invitation.create({
        data: {
          ...invitation,
          inviterId: emailAccountId,
          status: "pending",
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
    });
    afterAll(cleanup);

    it("allows only one concurrent acceptance", async () => {
      const results = await Promise.allSettled([
        acceptOrganizationInvitation(input),
        acceptOrganizationInvitation(input),
      ]);
      expect(results.find((r) => r.status === "fulfilled")?.value).toEqual({
        created: true,
      });
      const rejected = results.find((r) => r.status === "rejected");
      expect(rejected?.reason).toBeInstanceOf(SafeError);
      expect(rejected?.reason).toMatchObject({
        message: "This invitation is no longer valid.",
        statusCode: 400,
      });
      expect(
        await prisma.member.findUnique({ where: { emailAccountId } }),
      ).toMatchObject({
        role: "admin",
        organizationId: invitation.organizationId,
      });
      expect(
        await prisma.invitation.findUnique({ where: { id: invitation.id } }),
      ).toMatchObject({ status: "accepted" });
    });

    it.each([
      "rename",
      "expiry",
      "role change",
      "wrong owner",
      "wrong organization",
      "changed invitation address",
    ])("rejects %s without consuming the invitation", async (scenario) => {
      if (scenario === "rename")
        await prisma.emailAccount.update({
          where: { id: emailAccountId },
          data: { email: "renamed@example.org" },
        });
      if (scenario === "changed invitation address")
        await prisma.invitation.update({
          where: { id: invitation.id },
          data: { email: "someone-else@example.org" },
        });
      if (scenario === "expiry")
        await prisma.invitation.update({
          where: { id: invitation.id },
          data: { expiresAt: new Date(0) },
        });
      if (scenario === "role change")
        await prisma.invitation.update({
          where: { id: invitation.id },
          data: { role: "member" },
        });
      await expect(
        acceptOrganizationInvitation({
          ...input,
          invitation:
            scenario === "wrong organization"
              ? { ...invitation, organizationId: "another-org" }
              : invitation,
          userId: scenario === "wrong owner" ? "another-user" : userId,
        }),
      ).rejects.toThrow("no longer valid");
      expect(await prisma.member.count({ where: { emailAccountId } })).toBe(0);
      expect(
        await prisma.invitation.findUnique({ where: { id: invitation.id } }),
      ).toMatchObject({ status: "pending" });
    });

    it("rolls back acceptance when a competing membership prevents the insert", async () => {
      await prisma.organization.create({
        data: {
          id: "invitation-db-other",
          name: "Other",
          slug: "invitation-db-other",
          members: { create: { emailAccountId, role: "member" } },
        },
      });
      await expect(acceptOrganizationInvitation(input)).rejects.toThrow();
      expect(
        await prisma.invitation.findUnique({ where: { id: invitation.id } }),
      ).toMatchObject({ status: "pending" });
      expect(
        await prisma.member.findUnique({ where: { emailAccountId } }),
      ).toMatchObject({ organizationId: "invitation-db-other" });
    });

    it("preserves an existing member's role", async () => {
      await prisma.member.create({
        data: {
          emailAccountId,
          organizationId: invitation.organizationId,
          role: "member",
        },
      });
      expect(await acceptOrganizationInvitation(input)).toEqual({
        created: false,
      });
      expect(
        await prisma.member.findUnique({ where: { emailAccountId } }),
      ).toMatchObject({ role: "member" });
    });
  },
);

async function cleanup() {
  await prisma.organization.deleteMany({
    where: { id: { in: [invitation.organizationId, "invitation-db-other"] } },
  });
  await prisma.user.deleteMany({ where: { id: userId } });
}
