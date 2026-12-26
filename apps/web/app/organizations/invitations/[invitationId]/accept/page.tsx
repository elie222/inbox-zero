import { redirect } from "next/navigation";
import { AcceptInvitation } from "@/app/organizations/invitations/[invitationId]/accept/AcceptInvitation";
import { AppLinguiProvider } from "@/providers/AppLinguiProvider";
import { auth } from "@/utils/auth";
import { getLocale } from "@/utils/i18n/server";
import prisma from "@/utils/prisma";

export default async function AcceptInvitationPage(props: {
  params: Promise<{ invitationId: string }>;
}) {
  const { invitationId } = await props.params;
  const session = await auth();

  // Uses the same session check as the login page, so login never sends the
  // user straight back here while they are still signed out.
  if (!session?.user) {
    redirect(
      `/login?next=${encodeURIComponent(`/organizations/invitations/${invitationId}/accept`)}`,
    );
  }

  const [locale, invitation] = await Promise.all([
    getLocale(),
    getInvitationForRecipient({ invitationId, userId: session.user.id }),
  ]);

  return (
    <AppLinguiProvider locale={locale}>
      <AcceptInvitation
        key={invitationId}
        invitationId={invitationId}
        invitation={invitation}
      />
    </AppLinguiProvider>
  );
}

// Only the invited user may learn who sent an invitation, so the details are
// withheld from anyone else who opens the link.
async function getInvitationForRecipient({
  invitationId,
  userId,
}: {
  invitationId: string;
  userId: string;
}) {
  const invitation = await prisma.invitation.findUnique({
    where: { id: invitationId },
    select: {
      email: true,
      organization: { select: { name: true } },
      inviter: { select: { email: true } },
    },
  });
  if (!invitation) return;

  const recipientAccount = await prisma.emailAccount.findFirst({
    where: {
      userId,
      email: { equals: invitation.email.trim(), mode: "insensitive" },
    },
    select: { id: true },
  });
  if (!recipientAccount) return;

  return {
    organizationName: invitation.organization.name,
    inviterEmail: invitation.inviter.email,
  };
}
