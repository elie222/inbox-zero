"use client";

import { useAction } from "next-safe-action/hooks";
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
  const { execute: executeAssess } = useAction(
    assessAction.bind(null, emailAccountId),
  );
  const { execute: executeAnalyzeWritingStyle } = useAction(
    analyzeWritingStyleAction.bind(null, emailAccountId),
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: only run once per account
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
      executeAssess();
    }

    if (
      !emailAccount.hasWritingStyle &&
      !writingStyleAnalyzedAccounts[emailAccountId]
    ) {
      writingStyleAnalyzedAccounts[emailAccountId] = true;
      executeAnalyzeWritingStyle();
    }
  }, [emailAccountId, emailAccount, isLoading, isAccountOwner]);

  return null;
}
