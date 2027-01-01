"use client";

import type { I18n } from "@lingui/core";
import { msg, plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import Image from "next/image";
import type { ReactNode } from "react";
import { AssistantInlineEmailResponse } from "@/components/assistant-chat/assistant-inline-email-response";
import {
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
} from "@/components/ai-elements/reasoning";
import {
  AddToKnowledgeBase,
  BasicToolInfo,
  CreatedRuleToolCard,
  PendingDeleteMemoryToolCard,
  PendingDeleteRuleToolCard,
  PendingDeleteSplitCard,
  PendingSaveMemoryToolCard,
  PendingCreateRuleToolCard,
  PendingTrashThreadsCard,
  ForwardEmailResult,
  getManageInboxActionLabel,
  ManageInboxResult,
  ManageSenderCategoryResult,
  ReadEmailResult,
  ReplyEmailResult,
  SearchInboxResult,
  SendEmailResult,
  UpdatePersonalInstructions,
  UpdatedLearnedPatterns,
  UpdatedRule,
  UpdatedRuleActions,
  UpdatedRuleConditions,
  UpdatedRuleState,
} from "@/components/assistant-chat/tools";
import type { ChatMessage } from "@/components/assistant-chat/types";
import type { ThreadLookup } from "@/components/assistant-chat/tools";
import { formatToolLabel } from "@/components/assistant-chat/tool-label";
import { BulkInboxActionCard } from "@/components/assistant-chat/bulk-inbox-action-card";
import {
  pendingBulkInboxActionToolOutputSchema,
  pendingTrashThreadsToolOutputSchema,
} from "@/utils/actions/assistant-chat.validation";
import {
  isManageInboxAction,
  type ManageInboxAction,
  requiresThreadIds,
} from "@/utils/ai/assistant/manage-inbox-actions";
import type { DeleteRuleOutput } from "@/utils/ai/assistant/tools/rules/delete-rule-tool";
import { PremiumAlertWithData } from "@/components/PremiumAlert";
import { getUserVisibleToolFailureMessage } from "@/utils/ai/assistant/chat-response-guard";
import { isToolErrorHiddenFromUser } from "@/utils/ai/assistant/tool-error-visibility";
import { parseMailScreenAction } from "@/utils/ai/assistant/mail-screen-action";

interface MessagePartProps {
  disableConfirm: boolean;
  isPersistedMessage: boolean;
  isStreaming: boolean;
  messageId: string;
  part: ChatMessage["parts"][0];
  partIndex: number;
  threadLookup: ThreadLookup;
}

type LegacyRuleToolPart =
  | {
      type: "tool-updateRuleConditions";
      toolCallId: string;
      state: string;
      input: Parameters<typeof UpdatedRuleConditions>[0]["args"];
      output?: unknown;
    }
  | {
      type: "tool-updateRuleActions";
      toolCallId: string;
      state: string;
      input: Parameters<typeof UpdatedRuleActions>[0]["args"];
      output?: unknown;
    };

type ManageInboxInputForDisplay = {
  action: ManageInboxAction;
  fromEmails?: string[] | null;
  label?: string | null;
  labelName?: string | null;
  read?: boolean | null;
  threadIds?: string[] | null;
};

type LegacyUpdateRuleStatePart = {
  type: "tool-updateRuleState";
  toolCallId: string;
  state: string;
  input: Parameters<typeof UpdatedRuleState>[0]["args"];
  output?: unknown;
};

type LegacyUpdateRuleStateOutput = Parameters<
  typeof UpdatedRuleState
>[0]["output"];

function isLegacyUpdateRuleStatePart(
  part: unknown,
): part is LegacyUpdateRuleStatePart {
  return (
    typeof part === "object" &&
    part !== null &&
    "type" in part &&
    part.type === "tool-updateRuleState"
  );
}

function ErrorToolCard({ error }: { error: string }) {
  return (
    <div className="text-xs text-muted-foreground">
      <Trans>Error: {error}</Trans>
    </div>
  );
}

function renderToolError(toolCallId: string, output: unknown) {
  const failureMessage = getToolFailureMessage(output);
  return failureMessage ? (
    <ErrorToolCard key={toolCallId} error={failureMessage} />
  ) : null;
}

function isOutputWithError(output: unknown): output is { error: unknown } {
  return typeof output === "object" && output !== null && "error" in output;
}

function isDeleteRuleOutput(output: unknown): output is DeleteRuleOutput {
  return (
    typeof output === "object" &&
    output !== null &&
    "success" in output &&
    typeof output.success === "boolean"
  );
}

function isLegacyUpdateRuleStateOutput(
  output: unknown,
): output is LegacyUpdateRuleStateOutput {
  return isDeleteRuleOutput(output);
}

function getOutputField<T>(output: unknown, field: string): T | undefined {
  if (typeof output === "object" && output !== null && field in output) {
    return (output as Record<string, unknown>)[field] as T;
  }
}

export function MessagePart({
  part,
  isStreaming,
  disableConfirm,
  isPersistedMessage,
  messageId,
  partIndex,
  threadLookup,
}: MessagePartProps) {
  const { t, i18n } = useLingui();
  const key = `${messageId}-${partIndex}`;

  if (part.type === "reasoning") {
    // Skip rendering if reasoning is redacted (limited token output from provider)
    if (!part.text || part.text === "[REDACTED]") return null;
    return (
      <Reasoning key={key} isStreaming={isStreaming} className="w-full">
        <ReasoningTrigger />
        <ReasoningContent>{part.text}</ReasoningContent>
      </Reasoning>
    );
  }

  if (part.type === "text") {
    const text = part.text;
    if (!text) return null;
    return (
      <AssistantInlineEmailResponse key={key}>
        {text}
      </AssistantInlineEmailResponse>
    );
  }

  if (part.type === "file") {
    if (part.mediaType.startsWith("image")) {
      return (
        <a
          key={key}
          href={part.url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-block"
        >
          <Image
            src={part.url}
            alt={part.filename ?? t`attachment`}
            width={256}
            height={256}
            className="max-h-64 max-w-full rounded-lg border object-contain"
            unoptimized
          />
        </a>
      );
    }
    return (
      <div
        key={key}
        className="inline-flex items-center gap-2 rounded-lg border bg-muted px-3 py-2 text-sm"
      >
        {part.filename ?? t`File`}
      </div>
    );
  }

  // Tool handling
  // Hidden errors are mistakes the model is expected to correct on its own.
  if (
    part.type.startsWith("tool-") &&
    "state" in part &&
    part.state === "output-available" &&
    isToolErrorHiddenFromUser(part.output)
  ) {
    return null;
  }

  if (part.type === "tool-getAccountOverview") {
    return renderToolStatus({
      part,
      loadingText: t`Loading account overview...`,
      renderSuccess: ({ toolCallId }) => (
        <BasicToolInfo key={toolCallId} text={t`Loaded account overview`} />
      ),
    });
  }

  if (part.type === "tool-getAssistantCapabilities") {
    return renderToolStatus({
      part,
      loadingText: t`Loading assistant capabilities...`,
      renderSuccess: ({ toolCallId }) => (
        <BasicToolInfo
          key={toolCallId}
          text={t`Loaded assistant capabilities`}
        />
      ),
    });
  }

  if (part.type === "tool-readInboxZeroDocs") {
    return renderToolStatus({
      part,
      loadingText: t`Checking Inbox Zero docs...`,
      renderSuccess: ({ toolCallId }) => (
        <BasicToolInfo key={toolCallId} text={t`Checked Inbox Zero docs`} />
      ),
    });
  }

  if (part.type === "tool-updateAssistantSettings") {
    return renderToolStatus({
      part,
      loadingText: t`Updating settings...`,
      renderSuccess: ({ toolCallId, output }) => {
        const appliedChanges = getOutputField<Array<unknown>>(
          output,
          "appliedChanges",
        );
        const appliedChangesCount = Array.isArray(appliedChanges)
          ? appliedChanges.length
          : null;
        return (
          <BasicToolInfo
            key={toolCallId}
            text={
              appliedChangesCount !== null
                ? t`Updated settings (${plural(appliedChangesCount, {
                    one: "# change",
                    other: "# changes",
                  })})`
                : t`Updated settings`
            }
          />
        );
      },
    });
  }

  if (part.type === "tool-searchInbox") {
    const { toolCallId, state } = part;
    if (state === "input-available") {
      return <BasicToolInfo key={toolCallId} text={t`Searching inbox...`} />;
    }
    if (state === "output-available") {
      return <SearchInboxResult key={toolCallId} outputs={[part.output]} />;
    }
  }

  if (part.type === "tool-controlMailScreen") {
    return renderToolStatus({
      part,
      loadingText: t`Updating your mail screen...`,
      renderSuccess: ({ toolCallId }) => (
        <BasicToolInfo
          key={toolCallId}
          text={getMailScreenActionLabel(part.input, i18n)}
        />
      ),
    });
  }

  if (part.type === "tool-manageSplitInbox") {
    return renderToolStatus({
      part,
      loadingText: t`Updating your split inbox...`,
      renderSuccess: ({ toolCallId }) =>
        part.output &&
        "pendingDelete" in part.output &&
        part.output.pendingDelete ? (
          <PendingDeleteSplitCard
            key={toolCallId}
            split={part.output.pendingDelete}
            disableConfirm={disableConfirm || !isPersistedMessage}
          />
        ) : (
          <BasicToolInfo
            key={toolCallId}
            text={getSplitInboxLabel(
              part.input?.action,
              part.output && "split" in part.output
                ? part.output.split?.name
                : part.input?.name,
              i18n,
            )}
          />
        ),
    });
  }

  if (part.type === "tool-readEmail") {
    const { toolCallId, state } = part;
    if (state === "input-available") {
      return <BasicToolInfo key={toolCallId} text={t`Reading email...`} />;
    }
    if (state === "output-available") {
      const { output } = part;
      if (isOutputWithError(output)) {
        return renderToolError(toolCallId, output);
      }
      return <ReadEmailResult key={toolCallId} output={output} />;
    }
  }

  if (part.type === "tool-manageInbox") {
    const { toolCallId, state } = part;
    const input = getManageInboxInputForDisplay(part.input);

    if (state === "input-available") {
      if (!input) {
        return <BasicToolInfo key={toolCallId} text={t`Updating inbox...`} />;
      }

      if (
        (input.action === "bulk_archive_senders" ||
          input.action === "unsubscribe_senders") &&
        input.fromEmails?.length
      ) {
        return (
          <ManageInboxResult
            key={toolCallId}
            input={input}
            output={getInProgressManageInboxOutput(input)}
            threadLookup={threadLookup}
            isInProgress
          />
        );
      }

      if (input.action === "trash_threads") {
        return (
          <BasicToolInfo
            key={toolCallId}
            text={t`Preparing to move emails to trash...`}
          />
        );
      }

      if (input.action === "delete_drafts") {
        return (
          <BasicToolInfo
            key={toolCallId}
            text={t`Preparing to delete drafts...`}
          />
        );
      }

      const actionText = getManageInboxActionLabel({
        action: input.action,
        read: input.read ?? true,
        labelApplied:
          input.action === "archive_threads"
            ? Boolean(input.label)
            : Boolean(input.label || input.labelName),
        inProgress: true,
      });

      return <BasicToolInfo key={toolCallId} text={i18n._(actionText)} />;
    }
    if (state === "output-available") {
      const { output } = part;
      if (isOutputWithError(output)) {
        return renderToolError(toolCallId, output);
      }
      const pendingTrash =
        pendingTrashThreadsToolOutputSchema.safeParse(output);
      if (pendingTrash.success) {
        return (
          <PendingTrashThreadsCard
            key={toolCallId}
            output={pendingTrash.data}
            chatMessageId={messageId}
            toolCallId={toolCallId}
            threadLookup={threadLookup}
            disableConfirm={disableConfirm || !isPersistedMessage}
          />
        );
      }
      return (
        <ManageInboxResult
          key={toolCallId}
          input={input ?? undefined}
          output={output}
          threadIds={
            input && requiresThreadIds(input.action)
              ? (input.threadIds ?? undefined)
              : undefined
          }
          threadLookup={threadLookup}
        />
      );
    }
  }

  if (part.type === "tool-sendEmail") {
    return renderPendingEmailAction({
      part,
      disableConfirm,
      isPersistedMessage,
      messageId,
      preparingText: t`Preparing email...`,
      ResultComponent: SendEmailResult,
    });
  }

  if (part.type === "tool-replyEmail") {
    return renderPendingEmailAction({
      part,
      disableConfirm,
      isPersistedMessage,
      messageId,
      preparingText: t`Preparing reply...`,
      ResultComponent: ReplyEmailResult,
    });
  }

  if (part.type === "tool-forwardEmail") {
    return renderPendingEmailAction({
      part,
      disableConfirm,
      isPersistedMessage,
      messageId,
      preparingText: t`Preparing forward...`,
      ResultComponent: ForwardEmailResult,
    });
  }

  if (part.type === "tool-getUserRulesAndSettings") {
    return renderToolStatus({
      part,
      loadingText: t`Reading rules and settings...`,
      renderSuccess: ({ toolCallId }) => (
        <BasicToolInfo key={toolCallId} text={t`Read rules and settings`} />
      ),
    });
  }

  if (part.type === "tool-getRuleExecutionForMessage") {
    return renderToolStatus({
      part,
      loadingText: t`Reading rule execution details...`,
      renderSuccess: ({ toolCallId }) => (
        <BasicToolInfo key={toolCallId} text={t`Read rule execution details`} />
      ),
    });
  }

  if (part.type === "tool-testRulesOnEmail") {
    return renderToolStatus({
      part,
      loadingText: t`Testing rules on this email...`,
      renderSuccess: ({ toolCallId }) => (
        <BasicToolInfo key={toolCallId} text={t`Tested rules`} />
      ),
    });
  }

  if (part.type === "tool-getLearnedPatterns") {
    return renderToolStatus({
      part,
      loadingText: t`Reading learned patterns...`,
      renderSuccess: ({ toolCallId }) => (
        <BasicToolInfo key={toolCallId} text={t`Read learned patterns`} />
      ),
    });
  }

  if (part.type === "tool-createRule") {
    const { toolCallId, state } = part;
    if (state === "input-available") {
      return (
        <BasicToolInfo
          key={toolCallId}
          text={t`Creating rule "${part.input.name}"...`}
        />
      );
    }
    if (state === "output-available") {
      const { output } = part;
      if (isOutputWithError(output)) {
        return renderToolError(toolCallId, output);
      }
      const requiresRuleConfirmation =
        getOutputField<boolean>(output, "requiresConfirmation") === true &&
        getOutputField<string>(output, "actionType") === "create_rule";
      const confirmationState =
        getOutputField<string>(output, "confirmationState") || "";
      if (
        requiresRuleConfirmation &&
        (confirmationState === "pending" || confirmationState === "processing")
      ) {
        return (
          <PendingCreateRuleToolCard
            key={toolCallId}
            args={part.input}
            output={output}
            chatMessageId={messageId}
            toolCallId={toolCallId}
            disableConfirm={disableConfirm || !isPersistedMessage}
          />
        );
      }
      const ruleId = getOutputField<string>(output, "ruleId");
      return (
        <CreatedRuleToolCard
          key={toolCallId}
          args={part.input}
          ruleId={ruleId}
        />
      );
    }
  }

  // These tools are no longer exposed to the assistant; updateRule replaces
  // them. Keep render-only support so older persisted chat messages still show
  // their historical tool cards instead of falling through to raw JSON.
  const legacyRulePart = part as unknown as LegacyRuleToolPart;

  if (legacyRulePart.type === "tool-updateRuleConditions") {
    const { toolCallId, state } = legacyRulePart;
    if (state === "input-available") {
      return (
        <BasicToolInfo
          key={toolCallId}
          text={t`Updating rule "${legacyRulePart.input.ruleName}" conditions...`}
        />
      );
    }
    if (state === "output-available") {
      const { output } = legacyRulePart;
      if (isOutputWithError(output)) {
        return renderToolError(toolCallId, output);
      }
      if (!isLegacyUpdateRuleStateOutput(output)) {
        return (
          <ErrorToolCard
            key={toolCallId}
            error={t`Missing rule update details`}
          />
        );
      }
      const ruleId = getOutputField<string>(output, "ruleId");
      if (!ruleId)
        return (
          <ErrorToolCard
            key={toolCallId}
            error={t`Missing rule ID in response`}
          />
        );
      return (
        <UpdatedRuleConditions
          key={toolCallId}
          args={legacyRulePart.input}
          ruleId={ruleId}
          originalConditions={getOutputField(output, "originalConditions")}
          updatedConditions={getOutputField(output, "updatedConditions")}
        />
      );
    }
  }

  if (legacyRulePart.type === "tool-updateRuleActions") {
    const { toolCallId, state } = legacyRulePart;
    if (state === "input-available") {
      return (
        <BasicToolInfo
          key={toolCallId}
          text={t`Updating rule "${legacyRulePart.input.ruleName}" actions...`}
        />
      );
    }
    if (state === "output-available") {
      const { output } = legacyRulePart;
      if (isOutputWithError(output)) {
        return renderToolError(toolCallId, output);
      }
      const ruleId = getOutputField<string>(output, "ruleId");
      if (!ruleId)
        return (
          <ErrorToolCard
            key={toolCallId}
            error={t`Missing rule ID in response`}
          />
        );
      return (
        <UpdatedRuleActions
          key={toolCallId}
          args={legacyRulePart.input}
          ruleId={ruleId}
          originalActions={getOutputField(output, "originalActions")}
          updatedActions={getOutputField(output, "updatedActions")}
        />
      );
    }
  }

  if (part.type === "tool-updateRule") {
    const { toolCallId, state } = part;
    if (state === "input-available") {
      return (
        <BasicToolInfo
          key={toolCallId}
          text={t`Updating rule "${part.input.ruleName}"...`}
        />
      );
    }
    if (state === "output-available") {
      const { output } = part;
      if (isOutputWithError(output)) {
        return renderToolError(toolCallId, output);
      }
      return <UpdatedRule key={toolCallId} args={part.input} output={output} />;
    }
  }

  if (part.type === "tool-deleteRule") {
    const { toolCallId, state } = part;
    if (state === "input-available") {
      return (
        <BasicToolInfo
          key={toolCallId}
          text={t`Preparing to delete rule "${part.input.ruleName}"...`}
        />
      );
    }
    if (state === "output-available") {
      const { output } = part;
      if (isOutputWithError(output)) {
        return renderToolError(toolCallId, output);
      }
      const ruleId = getOutputField<string>(output, "ruleId");
      if (!ruleId)
        return (
          <ErrorToolCard
            key={toolCallId}
            error={t`Missing rule ID in response`}
          />
        );

      const requiresDeleteConfirmation =
        getOutputField<boolean>(output, "requiresConfirmation") === true &&
        getOutputField<string>(output, "actionType") === "delete_rule";
      if (requiresDeleteConfirmation) {
        if (!isDeleteRuleOutput(output)) {
          return (
            <ErrorToolCard
              key={toolCallId}
              error={t`Missing delete rule confirmation details`}
            />
          );
        }

        return (
          <PendingDeleteRuleToolCard
            key={toolCallId}
            args={part.input}
            output={output}
            disableConfirm={disableConfirm || !isPersistedMessage}
          />
        );
      }

      const ruleName = getOutputField<string>(output, "ruleName");
      return (
        <BasicToolInfo
          key={toolCallId}
          text={t`Deleted rule "${ruleName || part.input.ruleName}"`}
        />
      );
    }
  }

  const legacyPart = part as unknown;
  if (isLegacyUpdateRuleStatePart(legacyPart)) {
    const { toolCallId, state } = legacyPart;
    if (state === "input-available") {
      const ruleName = legacyPart.input.ruleName;
      let text = t`Disabling rule "${ruleName}"...`;
      if (legacyPart.input.operation === "delete") {
        text = t`Preparing to delete rule "${ruleName}"...`;
      } else if (legacyPart.input.operation === "enable") {
        text = t`Enabling rule "${ruleName}"...`;
      }
      return <BasicToolInfo key={toolCallId} text={text} />;
    }
    if (state === "output-available") {
      const { output } = legacyPart;
      if (isOutputWithError(output)) {
        return renderToolError(toolCallId, output);
      }
      if (!isLegacyUpdateRuleStateOutput(output)) {
        return (
          <ErrorToolCard
            key={toolCallId}
            error={t`Missing rule update details`}
          />
        );
      }
      const ruleId = getOutputField<string>(output, "ruleId");
      if (!ruleId)
        return (
          <ErrorToolCard
            key={toolCallId}
            error={t`Missing rule ID in response`}
          />
        );

      const requiresDeleteConfirmation =
        getOutputField<boolean>(output, "requiresConfirmation") === true &&
        getOutputField<string>(output, "actionType") === "delete_rule";
      if (requiresDeleteConfirmation) {
        if (!isDeleteRuleOutput(output)) {
          return (
            <ErrorToolCard
              key={toolCallId}
              error={t`Missing delete rule confirmation details`}
            />
          );
        }

        return (
          <PendingDeleteRuleToolCard
            key={toolCallId}
            args={legacyPart.input}
            output={output}
            disableConfirm={disableConfirm || !isPersistedMessage}
          />
        );
      }

      return (
        <UpdatedRuleState
          key={toolCallId}
          args={legacyPart.input}
          output={output}
        />
      );
    }
  }

  if (part.type === "tool-updateLearnedPatterns") {
    const { toolCallId, state } = part;
    if (state === "input-available") {
      return (
        <BasicToolInfo
          key={toolCallId}
          text={t`Updating learned patterns for rule "${part.input.ruleName}"...`}
        />
      );
    }
    if (state === "output-available") {
      const { output } = part;
      if (isOutputWithError(output)) {
        return renderToolError(toolCallId, output);
      }
      const ruleId = getOutputField<string>(output, "ruleId");
      if (!ruleId)
        return (
          <ErrorToolCard
            key={toolCallId}
            error={t`Missing rule ID in response`}
          />
        );
      return (
        <UpdatedLearnedPatterns
          key={toolCallId}
          args={part.input}
          ruleId={ruleId}
        />
      );
    }
  }

  if (part.type === "tool-updatePersonalInstructions") {
    return renderToolStatus({
      part,
      loadingText: t`Updating personal instructions...`,
      renderSuccess: ({ toolCallId, output }) => {
        const updated = getOutputField<string>(output, "updated");
        return (
          <UpdatePersonalInstructions
            key={toolCallId}
            args={{
              personalInstructions:
                updated ??
                part.input?.personalInstructions ??
                t`Personal instructions updated.`,
              mode: part.input?.mode ?? "append",
            }}
          />
        );
      },
    });
  }

  if (part.type === "tool-addToKnowledgeBase") {
    const { toolCallId, state } = part;
    if (state === "input-available") {
      return (
        <BasicToolInfo key={toolCallId} text={t`Adding to knowledge base...`} />
      );
    }
    if (state === "output-available") {
      const { output } = part;
      if (isOutputWithError(output)) {
        return renderToolError(toolCallId, output);
      }
      return <AddToKnowledgeBase key={toolCallId} args={part.input} />;
    }
  }

  if (part.type === "tool-bulkManageInbox") {
    const { toolCallId, state } = part;

    if (state === "input-available") {
      return (
        <BasicToolInfo key={toolCallId} text="Checking matching emails..." />
      );
    }

    if (state === "output-available") {
      const parsed = pendingBulkInboxActionToolOutputSchema.safeParse(
        part.output,
      );
      if (parsed.success) {
        return (
          <BulkInboxActionCard
            key={toolCallId}
            output={parsed.data}
            chatMessageId={messageId}
            toolCallId={toolCallId}
            disableConfirm={disableConfirm || !isPersistedMessage}
          />
        );
      }
      if (isOutputWithError(part.output)) {
        return renderToolError(toolCallId, part.output);
      }
      return (
        <BasicToolInfo
          key={toolCallId}
          text={
            getOutputField<string>(part.output, "message") ||
            "No emails matched, so nothing changed."
          }
        />
      );
    }
  }

  if (part.type === "tool-saveMemory") {
    const { toolCallId, state } = part;

    if (state === "input-available") {
      return <BasicToolInfo key={toolCallId} text={t`Saving memory...`} />;
    }

    if (state === "output-available") {
      const { output } = part;
      if (isOutputWithError(output)) {
        return renderToolError(toolCallId, output);
      }

      const requiresConfirmation =
        getOutputField<boolean>(output, "requiresConfirmation") === true &&
        getOutputField<string>(output, "actionType") === "save_memory";

      if (requiresConfirmation) {
        return (
          <PendingSaveMemoryToolCard
            key={toolCallId}
            output={output}
            chatMessageId={messageId}
            toolCallId={toolCallId}
            disableConfirm={disableConfirm || !isPersistedMessage}
          />
        );
      }

      return <BasicToolInfo key={toolCallId} text={t`Memory saved`} />;
    }
  }

  if (part.type === "tool-deleteMemory") {
    const { toolCallId, state } = part;

    if (state === "input-available") {
      return <BasicToolInfo key={toolCallId} text={t`Deleting memory...`} />;
    }

    if (state === "output-available") {
      const { output } = part;
      if (isOutputWithError(output)) {
        return renderToolError(toolCallId, output);
      }

      const requiresConfirmation =
        getOutputField<boolean>(output, "requiresConfirmation") === true &&
        getOutputField<string>(output, "actionType") === "delete_memory";

      if (requiresConfirmation) {
        return (
          <PendingDeleteMemoryToolCard
            key={toolCallId}
            output={output}
            chatMessageId={messageId}
            toolCallId={toolCallId}
            disableConfirm={disableConfirm || !isPersistedMessage}
          />
        );
      }

      return <BasicToolInfo key={toolCallId} text={t`Memory deleted`} />;
    }
  }

  if (part.type === "tool-searchMemories") {
    return renderToolStatus({
      part,
      loadingText: t`Searching memories...`,
      renderSuccess: ({ toolCallId, output }) => {
        const memories = getOutputField<Array<unknown>>(output, "memories");
        const memoriesCount = Array.isArray(memories) ? memories.length : null;
        if (memoriesCount === 0) {
          return null;
        }
        return (
          <BasicToolInfo
            key={toolCallId}
            text={
              memoriesCount === null
                ? t`Found matching memories`
                : t`Found ${plural(memoriesCount, {
                    one: "# memory",
                    other: "# memories",
                  })}`
            }
          />
        );
      },
    });
  }

  if (part.type === "tool-getSenderCategoryOverview") {
    return renderToolStatus({
      part,
      loadingText: t`Checking sender categories...`,
      renderSuccess: ({ toolCallId, output }) => (
        <BasicToolInfo
          key={toolCallId}
          text={getSenderCategoryOverviewSuccessText(output, i18n)}
        />
      ),
    });
  }

  if (part.type === "tool-startSenderCategorization") {
    return renderToolStatus({
      part,
      loadingText: t`Starting sender categorization...`,
      renderSuccess: ({ toolCallId, output }) =>
        getOutputField<boolean>(output, "upgradeRequired") ? (
          <div key={toolCallId}>
            <BasicToolInfo text={t`Sender categorization needs AI access`} />
            <PremiumAlertWithData className="my-2" />
          </div>
        ) : (
          <BasicToolInfo
            key={toolCallId}
            text={getStartSenderCategorizationSuccessText(output, i18n)}
          />
        ),
    });
  }

  if (part.type === "tool-getSenderCategorizationStatus") {
    return renderToolStatus({
      part,
      loadingText: t`Checking categorization progress...`,
      renderSuccess: ({ toolCallId, output }) => (
        <BasicToolInfo
          key={toolCallId}
          text={getSenderCategorizationStatusSuccessText(output, i18n)}
        />
      ),
    });
  }

  if (part.type === "tool-manageSenderCategory") {
    const { toolCallId, state } = part;
    if (state === "input-available") {
      const categoryName = part.input.categoryName?.trim();
      return (
        <BasicToolInfo
          key={toolCallId}
          text={
            categoryName
              ? t`Archiving "${categoryName}" category...`
              : t`Archiving category...`
          }
        />
      );
    }
    if (state === "output-available") {
      const failureMessage = getToolFailureMessage(part.output);
      if (failureMessage) {
        return <ErrorToolCard key={toolCallId} error={failureMessage} />;
      }
      return (
        <ManageSenderCategoryResult key={toolCallId} output={part.output} />
      );
    }
    return null;
  }

  if (part.type.startsWith("tool-")) {
    const toolPart = part as {
      type: `tool-${string}`;
      toolCallId: string;
      state: string;
      output?: unknown;
    };
    const toolLabel = formatToolLabel(toolPart.type);
    return renderToolStatus({
      part: toolPart,
      loadingText: t`Running ${toolLabel}...`,
      renderSuccess: ({ toolCallId, output }) => (
        <BasicToolInfo
          key={toolCallId}
          text={getToolSuccessMessage(output) ?? t`Completed ${toolLabel}`}
        />
      ),
    });
  }

  return null;
}

function getInProgressManageInboxOutput(input: {
  action: string;
  fromEmails?: string[] | null;
}) {
  return {
    action: input.action,
    senders: input.fromEmails ?? [],
    sendersCount: input.fromEmails?.length ?? 0,
  };
}

function getManageInboxInputForDisplay(
  input: unknown,
): ManageInboxInputForDisplay | null {
  if (typeof input !== "object" || input === null) return null;

  const value = input as Record<string, unknown>;
  const action = normalizeManageInboxActionForDisplay(value.action);
  if (!action) return null;

  return {
    action,
    fromEmails: getOptionalStringArray(value.fromEmails),
    label: getOptionalString(value.label),
    labelName: getOptionalString(value.labelName ?? value.categoryName),
    read: typeof value.read === "boolean" ? value.read : undefined,
    threadIds: getOptionalStringArray(value.threadIds),
  };
}

function normalizeManageInboxActionForDisplay(action: unknown) {
  if (typeof action !== "string") return;
  if (action === "categorize_threads") return "label_threads";
  if (action === "remove_category_threads") return "remove_label_threads";
  return isManageInboxAction(action) ? action : undefined;
}

// The browser applies these on its own and never reports back, so the labels
// describe the request rather than claim the result.
function getMailScreenActionLabel(input: unknown, i18n: I18n) {
  const action = parseMailScreenAction(input);
  if ("error" in action) return i18n._(msg`Updating your mail screen`);
  switch (action.action) {
    case "select_threads":
      return i18n._(
        msg`Selecting ${plural(action.threadIds.length, {
          one: "# email",
          other: "# emails",
        })} on screen`,
      );
    case "open_thread":
      return i18n._(msg`Opening the email on screen`);
    case "search": {
      const query = action.query;
      return i18n._(msg`Searching for "${query}" on screen`);
    }
    case "show_split":
      return i18n._(msg`Showing the split on screen`);
  }
}

function getOptionalString(value: unknown) {
  return typeof value === "string" ? value : undefined;
}

function getOptionalStringArray(value: unknown) {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
    ? value
    : undefined;
}

function renderToolStatus({
  part,
  loadingText,
  renderSuccess,
}: {
  part: {
    toolCallId: string;
    state: string;
    output?: unknown;
  };
  loadingText: string;
  renderSuccess: (args: { toolCallId: string; output: unknown }) => ReactNode;
}) {
  if (part.state === "input-available") {
    return <BasicToolInfo key={part.toolCallId} text={loadingText} />;
  }

  if (part.state === "output-available") {
    const failureMessage = getToolFailureMessage(part.output);
    if (failureMessage) {
      return <ErrorToolCard key={part.toolCallId} error={failureMessage} />;
    }

    return renderSuccess({ toolCallId: part.toolCallId, output: part.output });
  }

  return null;
}

function renderPendingEmailAction({
  part,
  disableConfirm,
  isPersistedMessage,
  messageId,
  preparingText,
  ResultComponent,
}: {
  part: {
    toolCallId: string;
    state: string;
    output?: unknown;
  };
  disableConfirm: boolean;
  isPersistedMessage: boolean;
  messageId: string;
  preparingText: string;
  ResultComponent: (props: {
    output: unknown;
    chatMessageId: string;
    toolCallId: string;
    disableConfirm: boolean;
  }) => ReactNode;
}) {
  const { toolCallId, state } = part;
  if (state === "input-available") {
    return <BasicToolInfo key={toolCallId} text={preparingText} />;
  }

  if (state === "output-available") {
    const failureMessage = getToolFailureMessage(part.output);
    if (failureMessage) {
      return <ErrorToolCard key={toolCallId} error={failureMessage} />;
    }

    return (
      <ResultComponent
        key={toolCallId}
        output={part.output}
        chatMessageId={messageId}
        toolCallId={toolCallId}
        disableConfirm={disableConfirm || !isPersistedMessage}
      />
    );
  }

  return null;
}

function getToolFailureMessage(output: unknown): string | null {
  return getUserVisibleToolFailureMessage(output);
}

function getToolSuccessMessage(output: unknown): string | null {
  if (typeof output !== "object" || output === null) return null;
  return toMessageString((output as Record<string, unknown>).message);
}

function getSenderCategoryOverviewSuccessText(
  output: unknown,
  i18n: I18n,
): string {
  const categories = getOutputField<Array<unknown>>(output, "categories");
  const categoryCount = Array.isArray(categories) ? categories.length : 0;
  const uncategorized =
    getOutputField<number>(output, "uncategorizedSenderCount") ?? 0;

  if (categoryCount === 0 && uncategorized === 0) {
    return i18n._(msg`No sender categories yet`);
  }

  if (uncategorized === 0) {
    return i18n._(
      msg`Found ${plural(categoryCount, {
        one: "# category",
        other: "# categories",
      })}`,
    );
  }
  if (categoryCount === 0) {
    return i18n._(
      msg`Found ${plural(uncategorized, {
        one: "# uncategorized sender",
        other: "# uncategorized senders",
      })}`,
    );
  }
  return i18n._(
    msg`Found ${plural(categoryCount, {
      one: "# category",
      other: "# categories",
    })}, ${plural(uncategorized, {
      one: "# uncategorized sender",
      other: "# uncategorized senders",
    })}`,
  );
}

function getStartSenderCategorizationSuccessText(
  output: unknown,
  i18n: I18n,
): string {
  const alreadyRunning = getOutputField<boolean>(output, "alreadyRunning");
  const totalQueued = getOutputField<number>(output, "totalQueuedSenders") ?? 0;

  if (alreadyRunning) {
    return i18n._(msg`Sender categorization already in progress`);
  }
  if (totalQueued > 0) {
    return i18n._(
      msg`Categorizing ${plural(totalQueued, {
        one: "# sender",
        other: "# senders",
      })}`,
    );
  }
  return i18n._(msg`No senders to categorize`);
}

function getSenderCategorizationStatusSuccessText(
  output: unknown,
  i18n: I18n,
): string {
  const status = getOutputField<string>(output, "status");
  const total = getOutputField<number>(output, "totalItems") ?? 0;
  const completed = getOutputField<number>(output, "completedItems") ?? 0;

  if (status === "completed") {
    return i18n._(msg`Categorization complete`);
  }
  if (status === "running") {
    return i18n._(msg`Categorizing senders (${completed} of ${total})`);
  }
  return i18n._(msg`Categorization hasn't started`);
}

function toMessageString(value: unknown): string | null {
  if (typeof value === "string" && value.trim().length > 0) return value;
  if (
    typeof value === "object" &&
    value !== null &&
    "message" in value &&
    typeof value.message === "string" &&
    value.message.trim().length > 0
  ) {
    return value.message;
  }
  return null;
}

function getSplitInboxLabel(
  action: string | undefined,
  name: string | null | undefined,
  i18n: I18n,
) {
  switch (action) {
    case "create":
      return name
        ? i18n._(msg`Created split "${name}"`)
        : i18n._(msg`Created split`);
    case "update":
    case "hideFromAll":
    case "showInAll":
      return name
        ? i18n._(msg`Updated split "${name}"`)
        : i18n._(msg`Updated split`);
    default:
      return i18n._(msg`Read your split inbox`);
  }
}
