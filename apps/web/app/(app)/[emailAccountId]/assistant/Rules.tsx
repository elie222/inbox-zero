"use client";

import Link from "next/link";
import { toast } from "sonner";
import {
  MoreHorizontalIcon,
  PenIcon,
  PlusIcon,
  HistoryIcon,
  Trash2Icon,
  SparklesIcon,
  CopyIcon,
} from "lucide-react";
import { useMemo } from "react";
import { Trans, useLingui } from "@lingui/react/macro";
import { LoadingContent } from "@/components/LoadingContent";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardHeader } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Switch } from "@/components/ui/switch";
import { deleteRuleAction, toggleRuleAction } from "@/utils/actions/rule";
import { setMemberOrganizationRuleEnabledAction } from "@/utils/actions/organization-rule";
import { Badge } from "@/components/Badge";
import { Tooltip } from "@/components/Tooltip";
import { getActionColor } from "@/components/PlanBadge";
import { toastError } from "@/components/Toast";
import { useRules } from "@/hooks/useRules";
import { LogicalOperator } from "@/generated/prisma/enums";
import type { ActionType, MessagingProvider } from "@/generated/prisma/client";
import { useAction } from "next-safe-action/hooks";
import { useAccount } from "@/providers/EmailAccountProvider";
import { prefixPath } from "@/utils/path";
import type { RulesResponse } from "@/app/api/user/rules/route";
import { getActionIcon, getVisibleActions } from "@/utils/action-display";
import { getActionDisplayText } from "@/utils/action-display-messages";
import { RuleDialog } from "./RuleDialog";
import { useDialogState } from "@/hooks/useDialogState";
import { useChat } from "@/providers/ChatProvider";
import { useSidebar } from "@/components/ui/sidebar";
import { useLabels } from "@/hooks/useLabels";
import { conditionsToString } from "@/app/(app)/[emailAccountId]/assistant/condition-messages";
import { TruncatedTooltipText } from "@/components/TruncatedTooltipText";
import { getRuleConfig, getDefaultActions } from "@/utils/rule/consts";
import {
  SYSTEM_RULE_ORDER,
  shouldShowSystemRule,
  sortRulesByCanonicalOrder,
} from "@/utils/rule/sort";
import {
  STEP_KEYS,
  getOnboardingStepHref,
} from "@/app/(app)/[emailAccountId]/onboarding/onboardingFlow";

export function Rules({
  showAddRuleButton = true,
}: {
  showAddRuleButton?: boolean;
}) {
  const { t, i18n } = useLingui();
  const { data, isLoading, error, mutate } = useRules();
  const { setOpen } = useSidebar();
  const { setInput } = useChat();

  const { userLabels } = useLabels();
  const ruleDialog = useDialogState<{
    ruleId?: string;
    editMode?: boolean;
    duplicateRule?: RulesResponse[number];
  }>();
  const onCreateRule = () => ruleDialog.onOpen();

  const { emailAccountId, provider } = useAccount();
  const { executeAsync: toggleRule } = useAction(
    toggleRuleAction.bind(null, emailAccountId),
  );
  const { executeAsync: toggleMemberOrgRule } = useAction(
    setMemberOrganizationRuleEnabledAction.bind(null, emailAccountId),
  );

  const handleToggle = async (
    rule: RulesResponse[number],
    enabled: boolean,
  ) => {
    const isOrgManaged = !!rule.organizationRuleId;
    const isSystemRule = !!rule.systemType;

    mutate(
      data?.map((r) => {
        if (isOrgManaged) {
          return r.id === rule.id
            ? {
                ...r,
                organizationRuleMemberEnabled: enabled,
                organizationRuleAdminStopped: enabled
                  ? false
                  : r.organizationRuleAdminStopped,
                enabled,
              }
            : r;
        }
        if (isSystemRule) {
          return r.systemType === rule.systemType ? { ...r, enabled } : r;
        }
        return r.id === rule.id ? { ...r, enabled } : r;
      }),
      { revalidate: false },
    );

    const result = isOrgManaged
      ? await toggleMemberOrgRule({ ruleId: rule.id, enabled })
      : await toggleRule({
          ruleId: isSystemRule ? undefined : rule.id,
          systemType: rule.systemType || undefined,
          enabled,
        });

    if (result?.serverError) {
      toastError({
        description: enabled
          ? t`There was an error enabling the rule. ${result.serverError || ""}`
          : t`There was an error disabling the rule. ${result.serverError || ""}`,
      });
    }

    mutate();
  };

  const rules: RulesResponse = useMemo(() => {
    const existingRules = data || [];

    const systemRulePlaceholders = SYSTEM_RULE_ORDER.flatMap((systemType) => {
      const existingRule = existingRules.find(
        (r) => r.systemType === systemType,
      );
      if (!shouldShowSystemRule(systemType, existingRule)) return [];
      if (existingRule) return [existingRule];

      const ruleConfiguration = getRuleConfig(systemType);

      return [
        {
          id: `placeholder-${systemType}`,
          name: ruleConfiguration.name,
          instructions: ruleConfiguration.instructions,
          enabled: false,
          runOnThreads: false,
          automate: true,
          actions: getDefaultActions(systemType, provider).map((action) => ({
            ...action,
            emailAccountId,
            messagingChannel: null,
            messagingChannelEmailAccountId: null,
          })),
          group: null,
          emailAccountId: emailAccountId,
          createdAt: new Date(),
          updatedAt: new Date(),
          categoryFilterType: null,
          conditionalOperator: LogicalOperator.OR,
          groupId: null,
          systemType,
          to: null,
          from: null,
          subject: null,
          body: null,
          promptText: null,
          organizationRuleId: null,
          organizationRuleMemberEnabled: null,
          organizationRuleAdminStopped: false,
          organizationRule: null,
        },
      ];
    });

    const userRules = existingRules.filter((rule) => !rule.systemType);

    return sortRulesByCanonicalOrder([...systemRulePlaceholders, ...userRules]);
  }, [data, emailAccountId, provider]);

  const hasRules = !!rules?.length;

  return (
    <div className="space-y-6">
      <Card>
        <LoadingContent loading={isLoading} error={error}>
          {hasRules ? (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-16 px-2 sm:px-4">
                    <Trans>Enabled</Trans>
                  </TableHead>
                  <TableHead className="px-2 sm:px-4">
                    <Trans>Name</Trans>
                  </TableHead>
                  <TableHead className="hidden sm:table-cell px-2 sm:px-4">
                    <Trans>Prompt</Trans>
                  </TableHead>
                  <TableHead className="px-2 sm:px-4">
                    <Trans>Action</Trans>
                  </TableHead>
                  <TableHead className="w-fit whitespace-nowrap px-1">
                    {showAddRuleButton && (
                      <div className="flex justify-end">
                        <div className="my-2">
                          <Button size="sm" onClick={onCreateRule}>
                            <PlusIcon className="mr-2 hidden size-4 md:block" />
                            <Trans>Add Rule</Trans>
                          </Button>
                        </div>
                      </div>
                    )}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rules.map((rule) => {
                  const isPlaceholder = rule.id.startsWith("placeholder-");
                  const isOrgManaged = !!rule.organizationRuleId;
                  const isDisabledByOrg =
                    isOrgManaged && rule.organizationRule?.enabled === false;

                  return (
                    <TableRow
                      key={rule.id}
                      className={`${!rule.enabled ? "bg-muted opacity-60" : ""} ${
                        isPlaceholder || isOrgManaged
                          ? "cursor-default"
                          : "cursor-pointer"
                      }`}
                      onClick={() => {
                        if (isPlaceholder || isOrgManaged) return;
                        ruleDialog.onOpen({ ruleId: rule.id, editMode: false });
                      }}
                    >
                      <TableCell
                        onClick={(e) => e.stopPropagation()}
                        className="text-center p-2 sm:p-4"
                      >
                        <Tooltip
                          content={t`Disabled by your organization`}
                          hide={!isDisabledByOrg}
                        >
                          <span>
                            <Switch
                              size="sm"
                              checked={rule.enabled}
                              disabled={isDisabledByOrg}
                              onCheckedChange={(enabled) =>
                                handleToggle(rule, enabled)
                              }
                            />
                          </span>
                        </Tooltip>
                      </TableCell>
                      <TableCell className="font-medium p-2 sm:p-4">
                        <div className="flex items-center gap-2">
                          {rule.name}
                          {isOrgManaged && (
                            <Tooltip content={t`Managed by Organization`}>
                              <Badge color="blue">
                                <Trans>Org</Trans>
                              </Badge>
                            </Tooltip>
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="hidden sm:table-cell p-2 sm:p-4">
                        <TruncatedTooltipText
                          text={conditionsToString(rule, i18n)}
                          maxLength={50}
                          className="max-w-xs"
                        />
                      </TableCell>
                      <TableCell className="p-2 sm:p-4">
                        <ActionBadges
                          actions={rule.actions}
                          provider={provider}
                          labels={userLabels}
                        />
                      </TableCell>
                      <TableCell className="w-fit whitespace-nowrap text-center px-1 py-2">
                        {!isPlaceholder && (
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button
                                aria-haspopup="true"
                                size="icon"
                                variant="ghost"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <MoreHorizontalIcon className="size-4" />
                                <span className="sr-only">
                                  <Trans>Toggle menu</Trans>
                                </span>
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent
                              align="end"
                              onClick={(e) => e.stopPropagation()}
                            >
                              {!isOrgManaged && (
                                <>
                                  <DropdownMenuItem
                                    onClick={() => {
                                      ruleDialog.onOpen({
                                        ruleId: rule.id,
                                        editMode: true,
                                      });
                                    }}
                                  >
                                    <PenIcon className="mr-2 size-4" />
                                    <Trans>Edit manually</Trans>
                                  </DropdownMenuItem>
                                  <DropdownMenuItem
                                    onClick={() => {
                                      setInput(
                                        `I'd like to edit the "${rule.name}" rule:\n`,
                                      );
                                      setOpen((arr) => [
                                        ...arr,
                                        "chat-sidebar",
                                      ]);
                                    }}
                                  >
                                    <SparklesIcon className="mr-2 size-4" />
                                    <Trans>Edit via AI</Trans>
                                  </DropdownMenuItem>
                                  <DropdownMenuItem
                                    onClick={() => {
                                      ruleDialog.onOpen({
                                        duplicateRule: rule,
                                      });
                                    }}
                                  >
                                    <CopyIcon className="mr-2 size-4" />
                                    <Trans>Duplicate</Trans>
                                  </DropdownMenuItem>
                                </>
                              )}
                              <DropdownMenuItem asChild>
                                <Link
                                  href={prefixPath(
                                    emailAccountId,
                                    `/automation?tab=history&ruleId=${rule.id}`,
                                  )}
                                >
                                  <HistoryIcon className="mr-2 size-4" />
                                  <Trans>History</Trans>
                                </Link>
                              </DropdownMenuItem>
                              {!rule.systemType && !isOrgManaged && (
                                <>
                                  <DropdownMenuSeparator />

                                  <DropdownMenuItem
                                    onClick={async () => {
                                      const yes = confirm(
                                        t`Are you sure you want to delete the rule "${rule.name}"?`,
                                      );
                                      if (yes) {
                                        toast.promise(
                                          async () => {
                                            const res = await deleteRuleAction(
                                              emailAccountId,
                                              { id: rule.id },
                                            );

                                            if (
                                              res?.serverError ||
                                              res?.validationErrors
                                            ) {
                                              throw new Error(
                                                res?.serverError ||
                                                  t`There was an error deleting your rule`,
                                              );
                                            }

                                            mutate(
                                              (currentRules) =>
                                                currentRules?.filter(
                                                  (currentRule) =>
                                                    currentRule.id !== rule.id,
                                                ),
                                              { revalidate: false },
                                            );
                                            mutate();
                                          },
                                          {
                                            loading: t`Deleting rule...`,
                                            success: t`Rule deleted`,
                                            error: (error: unknown) =>
                                              t`Error deleting rule. ${
                                                error instanceof Error
                                                  ? error.message
                                                  : t`There was an error deleting your rule`
                                              }`,
                                            finally: () => {
                                              mutate();
                                            },
                                          },
                                        );
                                      }
                                    }}
                                  >
                                    <Trash2Icon className="mr-2 size-4" />
                                    <Trans>Delete</Trans>
                                  </DropdownMenuItem>
                                </>
                              )}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          ) : (
            <NoRules />
          )}
        </LoadingContent>
      </Card>

      <RuleDialog
        ruleId={ruleDialog.data?.ruleId}
        duplicateRule={ruleDialog.data?.duplicateRule}
        isOpen={ruleDialog.isOpen}
        onClose={ruleDialog.onClose}
        onSuccess={() => {
          mutate();
          ruleDialog.onClose();
        }}
        editMode={ruleDialog.data?.editMode}
      />
    </div>
  );
}

export function ActionBadges({
  actions,
  provider,
  labels,
}: {
  actions: {
    id: string;
    type: ActionType;
    label?: string | null;
    labelId?: string | null;
    folderName?: string | null;
    content?: string | null;
    to?: string | null;
    messagingChannel?: { provider: MessagingProvider } | null;
  }[];
  provider: string;
  labels: Array<{ id: string; name: string }>;
}) {
  const { i18n } = useLingui();
  const visibleActions = getVisibleActions(actions);

  return (
    <div className="flex gap-1 sm:gap-2 flex-wrap min-w-0 justify-start">
      {visibleActions.map((action) => {
        const Icon = getActionIcon(action.type);

        return (
          <Badge
            key={action.id}
            color={getActionColor(action.type)}
            className="w-fit sm:text-nowrap shrink-0"
          >
            <Icon className="size-3 mr-1.5 hidden sm:block" />
            {getActionDisplayText(action, provider, labels, i18n)}
          </Badge>
        );
      })}
    </div>
  );
}

function NoRules() {
  const { emailAccountId } = useAccount();

  return (
    <CardHeader>
      <CardDescription className="flex flex-col items-center gap-4 py-20">
        <Trans>You don't have any rules yet.</Trans>
        <div>
          <Button asChild size="sm">
            <Link
              href={getOnboardingStepHref(emailAccountId, STEP_KEYS.LABELS)}
            >
              <Trans>Set up default rules</Trans>
            </Link>
          </Button>
        </div>
      </CardDescription>
    </CardHeader>
  );
}
