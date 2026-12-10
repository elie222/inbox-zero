"use client";

import { type ComponentProps, useState } from "react";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import {
  CodeIcon,
  CopyIcon,
  DownloadIcon,
  MoreHorizontalIcon,
  PrinterIcon,
  SparklesIcon,
} from "lucide-react";
import { FixWithChat } from "@/app/(app)/[emailAccountId]/assistant/FixWithChat";
import { getRuleResultReasonDisplay } from "@/app/(app)/[emailAccountId]/assistant/ResultDisplay";
import { RuleActions } from "@/components/RuleActions";
import { useAccount } from "@/providers/EmailAccountProvider";
import { useChat } from "@/providers/ChatProvider";
import type { ThreadPlan } from "@/app/(app)/[emailAccountId]/mail/types";
import {
  fetchMessageSource,
  saveMessageSource,
} from "@/app/(app)/[emailAccountId]/mail/message-source";
import { MessageSourceDialog } from "@/app/(app)/[emailAccountId]/mail/MessageSourceDialog";
import { printMessages } from "@/app/(app)/[emailAccountId]/mail/print-messages";
import { copyMessages } from "@/app/(app)/[emailAccountId]/mail/copy-messages";
import { toastError, toastSuccess } from "@/components/Toast";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuPortal,
  DropdownMenuSubContent,
} from "@/components/ui/dropdown-menu";
import { ExecutedRuleStatus } from "@/generated/prisma/enums";
import { captureException } from "@/utils/error";
import type { ParsedMessage } from "@/utils/types";

type FixWithChatResults = ComponentProps<typeof FixWithChat>["results"];

export function MessageActionsMenu({
  message,
  plans,
  isLoadingPlans = false,
  onOpenMenu,
  showFixWithChat,
}: {
  message: ParsedMessage;
  plans: ThreadPlan[];
  isLoadingPlans?: boolean;
  onOpenMenu?: () => void;
  showFixWithChat: boolean;
}) {
  const { t, i18n } = useLingui();
  const { emailAccountId } = useAccount();
  const [isSourceOpen, setIsSourceOpen] = useState(false);
  const messagePlans = plans.filter((plan) => plan.messageId === message.id);
  const subject = message.headers.subject ?? "";

  const downloadMessage = async () => {
    try {
      saveMessageSource(
        await fetchMessageSource({ emailAccountId, messageId: message.id }),
        subject,
      );
    } catch (error) {
      captureException(error);
      toastError({ description: t`Unable to download this message` });
    }
  };

  const copyMessage = async () => {
    try {
      await copyMessages({ subject, messages: [message], i18n });
      toastSuccess({ description: t`Message copied` });
    } catch {
      toastError({ description: t`Unable to copy this message` });
    }
  };

  return (
    <>
      <DropdownMenu
        onOpenChange={(open) => {
          if (open) onOpenMenu?.();
        }}
      >
        <DropdownMenuTrigger asChild>
          <Button
            aria-label={t`More message actions`}
            size="iconXs"
            variant="ghostMuted"
            onClick={(event) => event.stopPropagation()}
          >
            <MoreHorizontalIcon className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
          onEscapeKeyDown={(event) => event.stopPropagation()}
        >
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <SparklesIcon className="mr-2 size-4" />
              <Trans>Matched reason</Trans>
            </DropdownMenuSubTrigger>
            <DropdownMenuPortal>
              <DropdownMenuSubContent
                className="max-h-[var(--radix-dropdown-menu-content-available-height)] w-[min(24rem,calc(100vw-1rem))] overflow-y-auto p-0"
                onClick={(event) => event.stopPropagation()}
                onKeyDown={(event) => event.stopPropagation()}
              >
                {isLoadingPlans ? (
                  <p className="p-3 text-muted-foreground text-xs">
                    <Trans>Loading…</Trans>
                  </p>
                ) : messagePlans.length ? (
                  messagePlans.map((plan) => (
                    <RuleAttribution
                      key={plan.id}
                      message={message}
                      plan={plan}
                      showFixWithChat={showFixWithChat}
                    />
                  ))
                ) : (
                  <p className="p-3 text-muted-foreground text-xs">
                    <Trans>No matched rules for this message.</Trans>
                  </p>
                )}
              </DropdownMenuSubContent>
            </DropdownMenuPortal>
          </DropdownMenuSub>

          <DropdownMenuSeparator />

          <DropdownMenuItem onSelect={copyMessage}>
            <CopyIcon className="mr-2 size-4" />
            <Trans>Copy message</Trans>
          </DropdownMenuItem>

          <DropdownMenuItem
            onSelect={() =>
              printMessages({ subject, messages: [message], i18n })
            }
          >
            <PrinterIcon className="mr-2 size-4" />
            <Trans>Print</Trans>
          </DropdownMenuItem>

          <DropdownMenuItem onSelect={downloadMessage}>
            <DownloadIcon className="mr-2 size-4" />
            <Trans>Download message</Trans>
          </DropdownMenuItem>

          <DropdownMenuItem onSelect={() => setIsSourceOpen(true)}>
            <CodeIcon className="mr-2 size-4" />
            <Trans>Show original</Trans>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <MessageSourceDialog
        emailAccountId={emailAccountId}
        messageId={message.id}
        subject={subject}
        open={isSourceOpen}
        onOpenChange={setIsSourceOpen}
      />
    </>
  );
}

function RuleAttribution({
  plan,
  message,
  showFixWithChat,
}: {
  plan: ThreadPlan;
  message: ParsedMessage | null;
  showFixWithChat: boolean;
}) {
  const { t, i18n } = useLingui();
  const { provider } = useAccount();
  const { setInput: setChatInput } = useChat();
  const reasonDisplay = getRuleResultReasonDisplay(plan.reason ?? "", i18n);

  return (
    <div className="min-w-0 border-border border-b px-3 py-3 last:border-b-0">
      <div className="min-w-0 text-xs">
        <span className="text-muted-foreground">
          {plan.status === ExecutedRuleStatus.APPLIED ? (
            <Trans>Applied rule:</Trans>
          ) : (
            <Trans>Matched rule:</Trans>
          )}{" "}
        </span>
        <span className="font-medium text-foreground break-words [overflow-wrap:anywhere]">
          {plan.rule?.name ?? t`a deleted rule`}
        </span>
      </div>

      {reasonDisplay.reason ? (
        <p className="mt-1.5 whitespace-pre-wrap text-foreground text-xs leading-relaxed break-words [overflow-wrap:anywhere]">
          {reasonDisplay.reason}
        </p>
      ) : null}

      {reasonDisplay.actionFailureMessages.length > 0 ? (
        <div className="mt-2 rounded-md bg-destructive/10 px-2 py-1.5 text-destructive text-xs">
          <div className="font-medium">
            <Plural
              value={reasonDisplay.actionFailureMessages.length}
              one="Action issue"
              other="Action issues"
            />
          </div>
          <ul className="mt-0.5 list-disc space-y-0.5 pl-4">
            {reasonDisplay.actionFailureMessages.map(
              (failureMessage, failureIndex) => (
                <li
                  className="break-words [overflow-wrap:anywhere]"
                  key={`${failureMessage}-${failureIndex}`}
                >
                  {failureMessage}
                </li>
              ),
            )}
          </ul>
        </div>
      ) : null}

      {plan.actionItems.length > 0 ? (
        <div className="mt-3 space-y-2">
          <div className="font-medium text-xs">
            {plan.status === ExecutedRuleStatus.APPLIED &&
            reasonDisplay.actionFailureMessages.length === 0 ? (
              <Trans>Actions applied</Trans>
            ) : (
              <Trans>Rule actions</Trans>
            )}
          </div>
          <RuleActions
            actions={plan.actionItems}
            provider={provider}
            labels={[]}
            showDetails={false}
          />
        </div>
      ) : null}

      {message && showFixWithChat ? (
        <div className="mt-2.5">
          <FixWithChat
            message={message}
            results={toFixResults(plan)}
            setInput={setChatInput}
          />
        </div>
      ) : null}
    </div>
  );
}

/**
 * `ThreadPlan` has no `createdAt`: the list route uses it to pick each rule's
 * latest execution per message and then drops it. `ResultsDisplay`, inside `FixWithChat`,
 * still requires one — but only as the key it groups and orders batches by, and
 * never renders it. Each menu entry passes a single result, so grouping has
 * nothing to do and any constant serves; a sentinel is honest about the
 * execution time being unknown here, where a real date would be invented.
 */
const FIX_RESULT_BATCH = new Date(0);

function toFixResults(plan: ThreadPlan): FixWithChatResults {
  return [
    {
      rule: plan.rule,
      actionItems: plan.actionItems,
      reason: plan.reason,
      status: plan.status,
      createdAt: FIX_RESULT_BATCH,
    },
  ];
}
