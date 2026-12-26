"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import Link from "next/link";
import { useAction } from "next-safe-action/hooks";
import { LoadingContent } from "@/components/LoadingContent";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { handleInvitationAction } from "@/utils/actions/organization";
import { WELCOME_PATH } from "@/utils/config";
import { getActionErrorMessage } from "@/utils/error";

export function AcceptInvitation({
  invitationId,
  invitation,
}: {
  invitationId: string;
  invitation?: { organizationName: string; inviterEmail: string };
}) {
  const { execute, result, isIdle, hasErrored, hasSucceeded } = useAction(
    handleInvitationAction,
  );

  const { t } = useLingui();

  // Joining lets the organization's admins run rules on this mailbox, so it
  // has to be a deliberate click and never a side effect of opening a link.
  if (isIdle) {
    return (
      <InvitationCard>
        <CardHeader>
          <CardTitle>
            {invitation ? (
              <Trans>Join {invitation.organizationName}?</Trans>
            ) : (
              <Trans>Join this organization?</Trans>
            )}
          </CardTitle>
          <CardDescription>
            {invitation ? (
              <Trans>
                {invitation.inviterEmail} invited you to join{" "}
                {invitation.organizationName}.
              </Trans>
            ) : (
              <Trans>You've been invited to join an organization.</Trans>
            )}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm text-muted-foreground">
            <Trans>
              Organization admins can add rules that run automatically on your
              email, including rules that reply to or forward it. Only join an
              organization you trust.
            </Trans>
          </p>
          <Button className="w-full" onClick={() => execute({ invitationId })}>
            <Trans>Join organization</Trans>
          </Button>
        </CardContent>
      </InvitationCard>
    );
  }

  return (
    <InvitationCard>
      <LoadingContent
        loading={!hasSucceeded && !hasErrored}
        error={
          hasErrored
            ? {
                error: getActionErrorMessage(result, {
                  fallback: t`Failed to accept the invitation`,
                }),
              }
            : undefined
        }
      >
        <CardHeader>
          <CardTitle>
            <Trans>Welcome!</Trans>
          </CardTitle>
          <CardDescription>
            <Trans>
              You're now part of the organization. Its rules that send, reply to
              or forward your email are off until you turn them on in your
              assistant rules.
            </Trans>
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button asChild className="w-full">
            <Link href={WELCOME_PATH}>
              <Trans>Continue</Trans>
            </Link>
          </Button>
        </CardContent>
      </LoadingContent>
    </InvitationCard>
  );
}

function InvitationCard({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-gray-50 p-4">
      <Card className="w-full max-w-md">{children}</Card>
    </div>
  );
}
