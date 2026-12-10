"use client";

import { useEffect } from "react";
import {
  analyzeWritingStyleAction,
  assessAction,
} from "@/utils/actions/assess";
import { useAccount } from "@/providers/EmailAccountProvider";
import { useOrgAccess } from "@/hooks/useOrgAccess";

const assessedAccounts: Record<string, boolean> = {};
const writingStyleAnalyzedAccounts: Record<string, boolean> = {};

export function AssessUser() {
  const { emailAccountId, emailAccount, isLoading } = useAccount();
  const { isAccountOwner } = useOrgAccess();

  useEffect(() => {
    // Skip assessment when an admin is viewing someone else's account, or while
    // account metadata is still loading so we don't fire no-op server actions.
    if (
      !emailAccountId ||
      !isAccountOwner ||
      isLoading ||
      emailAccount?.id !== emailAccountId
    ) {
      return;
    }

    if (!emailAccount.hasBehaviorProfile && !assessedAccounts[emailAccountId]) {
      assessedAccounts[emailAccountId] = true;
      assessAction(emailAccountId)
        .then((result) => {
          if (result?.serverError) assessedAccounts[emailAccountId] = false;
        })
        .catch(() => {
          assessedAccounts[emailAccountId] = false;
        });
    }

    if (
      !emailAccount.hasWritingStyle &&
      !writingStyleAnalyzedAccounts[emailAccountId]
    ) {
      writingStyleAnalyzedAccounts[emailAccountId] = true;
      analyzeWritingStyleAction(emailAccountId)
        .then((result) => {
          if (result?.serverError) {
            writingStyleAnalyzedAccounts[emailAccountId] = false;
          }
        })
        .catch(() => {
          writingStyleAnalyzedAccounts[emailAccountId] = false;
        });
    }
  }, [emailAccountId, emailAccount, isLoading, isAccountOwner]);

  return null;
}
