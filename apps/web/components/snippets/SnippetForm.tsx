"use client";

import { useLingui } from "@lingui/react/macro";
import { PaperclipIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/Input";
import { toastError, toastSuccess } from "@/components/Toast";
import { useAccount } from "@/providers/EmailAccountProvider";
import {
  createSnippetAction,
  updateSnippetAction,
} from "@/utils/actions/snippet";
import {
  createSnippetBody,
  updateSnippetBody,
  type CreateSnippetBody,
  type UpdateSnippetBody,
} from "@/utils/actions/snippet.validation";
import type { GetSnippetsResponse } from "@/app/api/user/snippets/route";
import {
  removeSnippetAttachmentFile,
  uploadSnippetAttachment,
} from "@/utils/snippets/snippet-attachment-client";
import {
  SNIPPET_ATTACHMENT_LIMITS,
  type SnippetAttachmentSummary,
} from "@/utils/snippets/snippet-attachment-limits";
import { SNIPPET_VARIABLE_TOKENS } from "@/utils/snippets/expand-snippet";

export type SnippetFormItem = GetSnippetsResponse["snippets"][number];

// Passed as values so the translation keeps the literal braces.
const VARIABLE_LIST = SNIPPET_VARIABLE_TOKENS.map((token) => `{${token}}`).join(
  ", ",
);
const CUSTOM_VARIABLE_EXAMPLE = "{topic}";

type SnippetFormValues = CreateSnippetBody | UpdateSnippetBody;

function formValues(
  item?: SnippetFormItem | null,
  initial?: Partial<CreateSnippetBody>,
): SnippetFormValues {
  if (item)
    return {
      content: item.content,
      id: item.id,
      shortcut: item.shortcut,
      subject: item.subject ?? "",
      to: item.to ?? "",
      cc: item.cc ?? "",
      bcc: item.bcc ?? "",
    };
  return {
    content: initial?.content ?? "",
    shortcut: initial?.shortcut ?? "",
    subject: initial?.subject ?? "",
    to: initial?.to ?? "",
    cc: initial?.cc ?? "",
    bcc: initial?.bcc ?? "",
  };
}

export function SnippetForm({
  closeDialog,
  editingItem,
  initialValues,
  onCreated,
  refetch,
}: {
  closeDialog: () => void;
  editingItem?: SnippetFormItem | null;
  initialValues?: Partial<CreateSnippetBody>;
  onCreated?: (snippet: SnippetFormItem) => void;
  refetch: () => void;
}) {
  const { t } = useLingui();
  const { emailAccountId } = useAccount();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [keptFiles, setKeptFiles] = useState<SnippetAttachmentSummary[]>(
    () => editingItem?.attachments ?? [],
  );
  const [newFiles, setNewFiles] = useState<File[]>([]);
  const {
    register,
    handleSubmit,
    reset,
    formState: { errors, isSubmitting },
  } = useForm<SnippetFormValues>({
    resolver: zodResolver(editingItem ? updateSnippetBody : createSnippetBody),
    defaultValues: formValues(editingItem, initialValues),
  });

  useEffect(() => {
    reset(formValues(editingItem, initialValues));
    setKeptFiles(editingItem?.attachments ?? []);
    setNewFiles([]);
  }, [editingItem, initialValues, reset]);

  const fileCount = keptFiles.length + newFiles.length;

  const addFiles = (files: File[]) => {
    const accepted: File[] = [];
    for (const file of files) {
      if (fileCount + accepted.length >= SNIPPET_ATTACHMENT_LIMITS.maxFiles) {
        toastError({
          description: t`A snippet can carry ${SNIPPET_ATTACHMENT_LIMITS.maxFiles} files at most.`,
        });
        break;
      }
      if (file.size > SNIPPET_ATTACHMENT_LIMITS.maxFileBytes) {
        const name = file.name;
        toastError({
          description: t`${name} is too large. Snippet files can be 3 MB at most.`,
        });
        continue;
      }
      accepted.push(file);
    }
    if (accepted.length) setNewFiles((current) => [...current, ...accepted]);
  };

  // Files change after the snippet itself is saved, so a new snippet has an
  // id to hang them on. A file that fails is reported and the rest go on.
  const syncFiles = async (snippetId: string) => {
    const removed = (editingItem?.attachments ?? []).filter(
      (attachment) => !keptFiles.some((kept) => kept.id === attachment.id),
    );
    const uploaded: SnippetAttachmentSummary[] = [];
    let failed = false;
    for (const attachment of removed) {
      await removeSnippetAttachmentFile({
        emailAccountId,
        snippetId,
        attachmentId: attachment.id,
      }).catch((error: Error) => {
        failed = true;
        toastError({ description: error.message });
      });
    }
    for (const file of newFiles) {
      await uploadSnippetAttachment({ emailAccountId, snippetId, file })
        .then((attachment) => uploaded.push(attachment))
        .catch((error: Error) => {
          failed = true;
          toastError({ description: error.message });
        });
    }
    return { attachments: [...keptFiles, ...uploaded], failed };
  };

  const onSubmit = async (data: SnippetFormValues) => {
    const result = editingItem
      ? await updateSnippetAction(emailAccountId, data as UpdateSnippetBody)
      : await createSnippetAction(emailAccountId, data);

    if (result?.serverError) {
      toastError({
        title: editingItem
          ? t`Error updating snippet`
          : t`Error creating snippet`,
        description: result.serverError,
      });
      return;
    }

    const created =
      !editingItem && result?.data && "snippet" in result.data
        ? result.data.snippet
        : null;
    const snippetId = editingItem?.id ?? created?.id;
    const { attachments, failed } = snippetId
      ? await syncFiles(snippetId)
      : { attachments: [], failed: false };

    if (!failed)
      toastSuccess({
        description: editingItem ? t`Snippet updated` : t`Snippet created`,
      });
    if (created) {
      onCreated?.({
        id: created.id,
        shortcut: created.shortcut,
        content: created.content,
        subject: created.subject,
        to: created.to,
        cc: created.cc,
        bcc: created.bcc,
        updatedAt: created.updatedAt,
        attachments,
      });
    }
    refetch();
    closeDialog();
  };

  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        // The form can open inside the composer; its submit must not reach
        // the composer's own form, which sends the email.
        event.stopPropagation();
        handleSubmit(onSubmit)(event);
      }}
    >
      <Input
        error={errors.shortcut}
        explainText={t`Type / or ; and the shortcut in a draft to insert the snippet.`}
        label={t`Shortcut`}
        leftText="/"
        name="shortcut"
        registerProps={register("shortcut")}
        type="text"
      />
      <Input
        autosizeTextarea
        error={errors.content}
        explainText={t`Use ${VARIABLE_LIST}. Any other name in braces, such as ${CUSTOM_VARIABLE_EXAMPLE}, asks for a value when you insert the snippet.`}
        label={t`Content`}
        name="content"
        registerProps={register("content")}
        rows={6}
        type="text"
      />
      <Input
        error={errors.subject}
        explainText={t`Fills an empty subject.`}
        label={t`Subject (optional)`}
        name="subject"
        registerProps={register("subject")}
        type="text"
      />
      <div className="grid gap-4 sm:grid-cols-3">
        <Input
          error={errors.to}
          label={t`To (optional)`}
          name="to"
          registerProps={register("to")}
          type="text"
        />
        <Input
          error={errors.cc}
          label={t`Cc (optional)`}
          name="cc"
          registerProps={register("cc")}
          type="text"
        />
        <Input
          error={errors.bcc}
          label={t`Bcc (optional)`}
          name="bcc"
          registerProps={register("bcc")}
          type="text"
        />
      </div>
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-sm font-medium">{t`Files`}</span>
          <Button
            disabled={fileCount >= SNIPPET_ATTACHMENT_LIMITS.maxFiles}
            onClick={() => fileInputRef.current?.click()}
            size="sm"
            type="button"
            variant="outline"
          >
            <PaperclipIcon className="mr-2 size-4" />
            {t`Attach`}
          </Button>
        </div>
        <input
          className="hidden"
          data-testid="snippet-attachments-input"
          multiple
          onChange={(event) => {
            addFiles(Array.from(event.target.files ?? []));
            event.target.value = "";
          }}
          ref={fileInputRef}
          type="file"
        />
        {fileCount > 0 ? (
          <ul className="space-y-1">
            {keptFiles.map((attachment) => (
              <SnippetFileRow
                key={attachment.id}
                name={attachment.filename}
                onRemove={() =>
                  setKeptFiles((current) =>
                    current.filter((item) => item.id !== attachment.id),
                  )
                }
              />
            ))}
            {newFiles.map((file, index) => (
              <SnippetFileRow
                key={`${file.name}-${index}`}
                name={file.name}
                onRemove={() =>
                  setNewFiles((current) =>
                    current.filter((_, position) => position !== index),
                  )
                }
              />
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">
            {t`Files attached to every draft the snippet is inserted into.`}
          </p>
        )}
      </div>
      <Button loading={isSubmitting} type="submit">
        {editingItem ? t`Update` : t`Save snippet`}
      </Button>
    </form>
  );
}

function SnippetFileRow({
  name,
  onRemove,
}: {
  name: string;
  onRemove: () => void;
}) {
  const { t } = useLingui();
  return (
    <li className="flex items-center justify-between gap-2 rounded-md border px-2 py-1 text-sm">
      <span className="truncate">{name}</span>
      <Button
        aria-label={t`Remove ${name}`}
        className="size-6"
        onClick={onRemove}
        size="icon"
        type="button"
        variant="ghost"
      >
        <XIcon className="size-3.5" />
      </Button>
    </li>
  );
}
