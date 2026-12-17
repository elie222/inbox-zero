"use client";

import type {
  EmailEditorHandle,
  EmailEditorSelection,
} from "@inboxzero/email-editor/web";
import { useLingui } from "@lingui/react/macro";
import { Loader2Icon, SparklesIcon, XIcon } from "lucide-react";
import { type RefObject, useState } from "react";
import { writeWithAiAction } from "@/utils/actions/ai-compose";
import { WRITE_WITH_AI_MAX_INSTRUCTION_LENGTH } from "@/utils/ai/compose/write-with-ai.constants";
import { getActionErrorMessage } from "@/utils/error";
import { cn } from "@/utils";

/** Marks the box so the composer's own keys (⌘↵ sends) leave it alone. */
export const WRITE_WITH_AI_ATTRIBUTE = "data-write-with-ai";

type WriteWithAiResponse = {
  html: string;
  target: "selection" | "body";
};

/**
 * Superhuman's Write with AI: an instruction box in the draft. The result
 * replaces the selection, or the message above the signature, through the
 * editor, which sanitizes it and records an undo step, so ⌘Z takes it back.
 */
export function WriteWithAiBox({
  editorRef,
  emailAccountId,
  threadId,
  selection,
  onClose,
  write = writeWithAiAction,
}: {
  editorRef: RefObject<EmailEditorHandle | null>;
  emailAccountId: string;
  /** The conversation a reply answers, for its context. */
  threadId?: string;
  /** Captured when the box opened, because the box takes the focus. */
  selection: EmailEditorSelection | null;
  onClose: () => void;
  write?: typeof writeWithAiAction;
}) {
  const { t } = useLingui();
  const [instruction, setInstruction] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const hasDraft = Boolean(editorRef.current?.getBodyText().trim());
  const presets = selection
    ? [t`Make it shorter`, t`Fix spelling and grammar`, t`Make it friendlier`]
    : hasDraft
      ? [
          t`Make it shorter`,
          t`Make it longer`,
          t`Fix spelling and grammar`,
          t`Make it more formal`,
        ]
      : [];

  const close = () => {
    onClose();
    editorRef.current?.focus();
  };

  const run = async (text: string) => {
    const editor = editorRef.current;
    if (!editor || loading || !text.trim()) return;
    setLoading(true);
    setError("");
    try {
      const result = await write(emailAccountId, {
        instruction: text.trim(),
        draftText: editor.getBodyText(),
        selectedText: selection?.text,
        threadId,
      });
      const data = result?.data as WriteWithAiResponse | undefined;
      if (!data?.html) {
        setError(getActionErrorMessage(result, t`Couldn't write that`));
        return;
      }
      const applied =
        data.target === "selection" && selection
          ? editor.replaceSelection(selection, data.html)
          : editor.replaceBody(data.html);
      if (!applied) {
        setError(t`The draft changed. Try again.`);
        return;
      }
      onClose();
    } catch {
      setError(t`Couldn't write that`);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      {...{ [WRITE_WITH_AI_ATTRIBUTE]: "" }}
      aria-label={t`Write with AI`}
      className="rounded-lg border border-blue-500/30 bg-blue-500/5 p-2"
      role="dialog"
    >
      <div className="flex items-center gap-2">
        {loading ? (
          <Loader2Icon className="size-4 shrink-0 animate-spin text-blue-600" />
        ) : (
          <SparklesIcon className="size-4 shrink-0 text-blue-600" />
        )}
        <input
          aria-label={t`What should the AI write?`}
          autoFocus
          className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          disabled={loading}
          maxLength={WRITE_WITH_AI_MAX_INSTRUCTION_LENGTH}
          onChange={(event) => setInstruction(event.target.value)}
          onKeyDown={(event) => {
            const isMod = event.metaKey || event.ctrlKey;
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              close();
            } else if (event.key === "Enter") {
              // Plain Enter would submit, and so send, the email form.
              event.preventDefault();
              event.stopPropagation();
              run(instruction);
            } else if (isMod && event.key.toLowerCase() === "j") {
              event.preventDefault();
              event.stopPropagation();
              close();
            }
          }}
          placeholder={
            selection
              ? t`Change the selected text: "Make it shorter", "Translate to German"`
              : t`"Write a reply that says…", "Make it shorter", "Translate to German"`
          }
          value={instruction}
        />
        <button
          aria-label={t`Close Write with AI`}
          className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
          onClick={close}
          type="button"
        >
          <XIcon className="size-3.5" />
        </button>
      </div>
      {presets.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1">
          {presets.map((preset) => (
            <button
              className={cn(
                "rounded-full border bg-background px-2 py-0.5 text-muted-foreground text-xs hover:text-foreground",
                loading && "pointer-events-none opacity-50",
              )}
              key={preset}
              onClick={() => {
                setInstruction(preset);
                run(preset);
              }}
              type="button"
            >
              {preset}
            </button>
          ))}
        </div>
      )}
      {error && (
        <p className="mt-1 text-destructive text-xs" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
