"use client";

import {
  type FormEvent,
  useCallback,
  useRef,
  useState,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { BracesIcon } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import type {
  EmailEditorHandle,
  EmailEditorSlashTrigger,
} from "@inboxzero/email-editor/web";
import type { GetSnippetsResponse } from "@/app/api/user/snippets/route";
import { SnippetForm } from "@/components/snippets/SnippetForm";
import {
  SnippetPicker,
  type SnippetPickerRef,
} from "@/components/snippets/SnippetPicker";
import { toastError } from "@/components/Toast";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Tooltip } from "@/components/Tooltip";
import { useSnippets } from "@/hooks/useSnippets";
import { useAccount } from "@/providers/EmailAccountProvider";
import {
  expandSnippetContent,
  findUnfilledSnippetVariables,
  formatSnippetDate,
  normalizeSnippetVariableName,
  type SnippetCustomValues,
  type SnippetVariables,
  snippetContentToHtml,
  snippetVariablesFromRecipient,
  snippetVariablesFromSender,
} from "@/utils/snippets/expand-snippet";
import {
  normalizeSnippetQuery,
  type SnippetMatchItem,
} from "@/utils/snippets/match-snippets";
import { attachSnippetFiles } from "@/utils/snippets/snippet-attachment-client";
import type { CreateSnippetBody } from "@/utils/actions/snippet.validation";

type ComposeSnippet = GetSnippetsResponse["snippets"][number];

/** Subject and recipients a snippet brings into the draft. */
export type SnippetDraftDefaults = {
  subject?: string;
  to?: string;
  cc?: string;
  bcc?: string;
};

const EMPTY_SNIPPETS: ComposeSnippet[] = [];

export function useComposeSnippets({
  editorRef,
  to,
  senderName,
  onApplyDefaults,
  onAttachFiles,
}: {
  editorRef: RefObject<EmailEditorHandle | null>;
  to?: string;
  /** The sending account's name, for {my_first_name}. */
  senderName?: string | null;
  onApplyDefaults?: (defaults: SnippetDraftDefaults) => void;
  onAttachFiles?: (files: File[]) => void | Promise<void>;
}) {
  const { t, i18n } = useLingui();
  const { emailAccountId } = useAccount();
  const { data, mutate } = useSnippets();
  const snippets = data?.snippets ?? EMPTY_SNIPPETS;
  const latest = useRef({
    onApplyDefaults,
    onAttachFiles,
    senderName,
    snippets,
    to,
  });
  latest.current = { onApplyDefaults, onAttachFiles, senderName, snippets, to };
  // Snippet files still being fetched, so a send can wait for them.
  const pendingFileLoadsRef = useRef(0);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerQuery, setPickerQuery] = useState("");
  const [formState, setFormState] = useState<{
    defaults?: Partial<CreateSnippetBody>;
    insertOnCreate: boolean;
    open: boolean;
  }>({ open: false, insertOnCreate: false });
  const closeForm = useCallback(() => {
    setFormState({ insertOnCreate: false, open: false });
  }, []);
  const [variablePrompt, setVariablePrompt] = useState<{
    names: string[];
    snippet: ComposeSnippet;
    variables: SnippetVariables;
  } | null>(null);

  const [slashTrigger, setSlashTrigger] =
    useState<EmailEditorSlashTrigger | null>(null);
  const slashPickerRef = useRef<SnippetPickerRef>(null);

  const variablesFor = useCallback(
    (snippet: ComposeSnippet): SnippetVariables => ({
      // A snippet that brings its own To speaks to that person when the
      // draft has nobody yet.
      ...snippetVariablesFromRecipient(
        latest.current.to?.trim() ? latest.current.to : (snippet.to ?? ""),
      ),
      ...snippetVariablesFromSender(latest.current.senderName),
      date: formatSnippetDate(new Date(), i18n.locale),
    }),
    [i18n.locale],
  );

  // Body at the caret, then subject and recipients, then the files, which
  // load in the background like files picked from disk.
  const finishSnippet = useCallback(
    (
      snippet: ComposeSnippet,
      variables: SnippetVariables,
      custom: SnippetCustomValues,
      insert: (html: string) => void,
    ) => {
      insert(snippetContentToHtml(snippet.content, variables, custom));
      const defaults: SnippetDraftDefaults = {
        subject: snippet.subject
          ? expandSnippetContent(snippet.subject, variables, custom)
          : undefined,
        to: snippet.to ?? undefined,
        cc: snippet.cc ?? undefined,
        bcc: snippet.bcc ?? undefined,
      };
      if (Object.values(defaults).some(Boolean))
        latest.current.onApplyDefaults?.(defaults);

      const attach = latest.current.onAttachFiles;
      if (!attach) return;
      attachSnippetFiles({
        emailAccountId,
        snippetId: snippet.id,
        attachments: snippet.attachments ?? [],
        pending: pendingFileLoadsRef,
        attach,
      }).catch((error: Error) => {
        toastError({
          title: t`The snippet's files could not be attached`,
          description: error.message,
        });
      });
    },
    [emailAccountId, t],
  );

  const applySnippet = useCallback(
    (
      picked: SnippetMatchItem | ComposeSnippet,
      insert: (html: string) => void,
      beforePrompt?: () => void,
    ) => {
      const snippet =
        latest.current.snippets.find((item) => item.id === picked.id) ??
        (picked as ComposeSnippet);
      const variables = variablesFor(snippet);
      const names = findUnfilledSnippetVariables(
        [snippet.content, snippet.subject],
        variables,
      );
      if (!names.length) {
        finishSnippet(snippet, variables, {}, insert);
        return;
      }
      beforePrompt?.();
      setVariablePrompt({ names, snippet, variables });
    },
    [finishSnippet, variablesFor],
  );

  const insertAtCaret = useCallback(
    (html: string) => {
      editorRef.current?.insertHtml(html);
    },
    [editorRef],
  );

  const openCreate = useCallback(
    (
      defaults?: Partial<CreateSnippetBody>,
      options?: { insertOnCreate?: boolean },
    ) => {
      setPickerOpen(false);
      setFormState({
        defaults: {
          content:
            defaults?.content ?? editorRef.current?.getSelectedText() ?? "",
          shortcut: defaults?.shortcut ?? "",
        },
        insertOnCreate: options?.insertOnCreate ?? false,
        open: true,
      });
    },
    [editorRef],
  );
  const onSlashKeyDown = useCallback(
    (event: KeyboardEvent) =>
      slashPickerRef.current?.onKeyDown({ event }) ?? false,
    [],
  );

  const toolbar = (
    <>
      {slashTrigger &&
        createPortal(
          <div
            className="fixed z-[100]"
            style={{
              left: slashTrigger.rect.left,
              top: slashTrigger.rect.bottom + 4,
            }}
          >
            <SnippetPicker
              onSelectCreate={() => {
                editorRef.current?.replaceSlashTrigger("");
                openCreate(
                  { shortcut: normalizeSnippetQuery(slashTrigger.query) },
                  { insertOnCreate: true },
                );
              }}
              onSelectSnippet={(snippet) => {
                applySnippet(
                  snippet,
                  (html) => {
                    // The trigger is already gone when values were asked for.
                    if (!editorRef.current?.replaceSlashTrigger(html))
                      insertAtCaret(html);
                  },
                  () => editorRef.current?.replaceSlashTrigger(""),
                );
              }}
              query={slashTrigger.query}
              ref={slashPickerRef}
              snippets={snippets}
            />
          </div>,
          document.body,
        )}
      <Popover
        onOpenChange={(open) => {
          setPickerOpen(open);
          if (!open) setPickerQuery("");
        }}
        open={pickerOpen}
      >
        <Tooltip content={t`Insert snippet`}>
          <PopoverTrigger asChild>
            <Button
              aria-label={t`Insert snippet`}
              className="hover:bg-transparent"
              size="icon"
              type="button"
              variant="ghostMuted"
            >
              <BracesIcon className="size-4" />
            </Button>
          </PopoverTrigger>
        </Tooltip>
        <PopoverContent
          align="end"
          className="w-auto border-0 bg-transparent p-0 shadow-none"
          data-snippet-picker=""
        >
          <SnippetPicker
            onQueryChange={setPickerQuery}
            onSelectCreate={() => {
              openCreate({
                content: editorRef.current?.getSelectedText() ?? "",
              });
            }}
            onSelectSnippet={(snippet) => {
              setPickerOpen(false);
              applySnippet(snippet, insertAtCaret);
            }}
            query={pickerQuery}
            snippets={snippets}
          />
        </PopoverContent>
      </Popover>
      <Dialog
        onOpenChange={(open) => {
          if (!open) closeForm();
        }}
        open={formState.open}
      >
        <DialogContent
          className="max-h-[85vh] max-w-lg overflow-y-auto"
          data-snippet-picker=""
          onEscapeKeyDown={(event) => event.stopPropagation()}
        >
          <DialogHeader>
            <DialogTitle>
              <Trans>Save snippet</Trans>
            </DialogTitle>
            <DialogDescription className="sr-only">
              <Trans>Save a reusable snippet.</Trans>
            </DialogDescription>
          </DialogHeader>
          <SnippetForm
            closeDialog={closeForm}
            initialValues={formState.defaults}
            onCreated={(snippet) => {
              if (formState.insertOnCreate)
                applySnippet(snippet, insertAtCaret);
            }}
            refetch={() => {
              mutate();
            }}
          />
        </DialogContent>
      </Dialog>
      <SnippetVariablesDialog
        names={variablePrompt?.names ?? []}
        onCancel={() => {
          setVariablePrompt(null);
          editorRef.current?.focus();
        }}
        onSubmit={(values) => {
          const prompt = variablePrompt;
          setVariablePrompt(null);
          if (!prompt) return;
          finishSnippet(
            prompt.snippet,
            prompt.variables,
            values,
            insertAtCaret,
          );
        }}
        open={Boolean(variablePrompt)}
        shortcut={variablePrompt?.snippet.shortcut ?? ""}
      />
    </>
  );

  return {
    onSlashKeyDown,
    onSlashTrigger: setSlashTrigger,
    openPicker: useCallback(() => setPickerOpen(true), []),
    pendingFileLoadsRef,
    toolbar,
  };
}

/** Asks for the values of a snippet's variables before it is inserted. */
function SnippetVariablesDialog({
  names,
  onCancel,
  onSubmit,
  open,
  shortcut,
}: {
  names: string[];
  onCancel: () => void;
  onSubmit: (values: SnippetCustomValues) => void;
  open: boolean;
  shortcut: string;
}) {
  const { t } = useLingui();
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const form = new FormData(event.currentTarget);
    const values: SnippetCustomValues = {};
    for (const name of names) {
      values[normalizeSnippetVariableName(name)] = String(form.get(name) ?? "");
    }
    onSubmit(values);
  };

  return (
    <Dialog
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
      open={open}
    >
      <DialogContent
        className="max-w-md"
        data-snippet-picker=""
        onEscapeKeyDown={(event) => event.stopPropagation()}
      >
        <DialogHeader>
          <DialogTitle>
            <Trans>Fill in /{shortcut}</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>
              These values go into the snippet where it is inserted.
            </Trans>
          </DialogDescription>
        </DialogHeader>
        <form className="space-y-3" onSubmit={submit}>
          {names.map((name, index) => (
            <div className="space-y-1" key={name}>
              <Label htmlFor={`snippet-variable-${index}`}>{name}</Label>
              <Input
                autoFocus={index === 0}
                id={`snippet-variable-${index}`}
                name={name}
              />
            </div>
          ))}
          <DialogFooter>
            <Button onClick={onCancel} type="button" variant="outline">
              {t`Cancel`}
            </Button>
            <Button type="submit">{t`Insert`}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
