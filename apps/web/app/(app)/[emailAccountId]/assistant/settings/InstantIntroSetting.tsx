"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { SettingCard } from "@/components/SettingCard";
import { toastError, toastSuccess } from "@/components/Toast";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useEmailAccountFull } from "@/hooks/useEmailAccountFull";
import { useAccount } from "@/providers/EmailAccountProvider";
import { updateInstantIntroAction } from "@/utils/actions/instant-intro";
import {
  DEFAULT_INSTANT_INTRO_TEXT,
  INSTANT_INTRO_MAX_LENGTH,
  renderInstantIntro,
  resolveInstantIntroText,
} from "@/utils/instant-intro/instant-intro";

// Passed as values so the translation keeps the literal braces.
const FIRST_NAME_VARIABLE = "{first_name}";
const FULL_NAME_VARIABLE = "{full_name}";
const EXAMPLE_INTRODUCER = "Alex Rivera <alex@example.com>";

export function InstantIntroSetting() {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);

  return (
    <SettingCard
      title={t`Instant Intro`}
      description={t`Press ⌘⇧I in a reply to an introduction: the introducer moves to Bcc, the people introduced move to To, and a thank-you line goes above your message.`}
      right={
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogTrigger asChild>
            <Button size="sm" variant="outline">
              <Trans>Edit</Trans>
            </Button>
          </DialogTrigger>
          <DialogContent className="max-w-lg">
            <DialogHeader>
              <DialogTitle>
                <Trans>Instant Intro</Trans>
              </DialogTitle>
              <DialogDescription>
                <Trans>
                  The line put above your reply when ⌘⇧I moves the introducer to
                  Bcc. Use {FIRST_NAME_VARIABLE} or {FULL_NAME_VARIABLE} for the
                  introducer.
                </Trans>
              </DialogDescription>
            </DialogHeader>
            <InstantIntroForm onSaved={() => setOpen(false)} />
          </DialogContent>
        </Dialog>
      }
    />
  );
}

function InstantIntroForm({ onSaved }: { onSaved: () => void }) {
  const { t } = useLingui();
  const { emailAccountId } = useAccount();
  const { data, mutate } = useEmailAccountFull();
  const [text, setText] = useState(() =>
    resolveInstantIntroText(data?.instantIntroText),
  );
  const [saving, setSaving] = useState(false);

  const save = async (value: string) => {
    setSaving(true);
    const result = await updateInstantIntroAction(emailAccountId, {
      text: value,
    });
    setSaving(false);
    if (result?.serverError || result?.validationErrors) {
      toastError({
        title: t`Could not save the Instant Intro line`,
        description: result.serverError ?? "",
      });
      return;
    }
    if (data) {
      mutate(
        { ...data, instantIntroText: result?.data?.instantIntroText ?? null },
        false,
      );
    }
    toastSuccess({ description: t`Instant Intro line saved` });
    onSaved();
  };

  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        save(text);
      }}
    >
      <Input
        aria-label={t`Instant Intro line`}
        maxLength={INSTANT_INTRO_MAX_LENGTH}
        onChange={(event) => setText(event.target.value)}
        placeholder={DEFAULT_INSTANT_INTRO_TEXT}
        value={text}
      />
      <p className="text-sm text-muted-foreground">
        <Trans>Preview:</Trans> {renderInstantIntro(text, EXAMPLE_INTRODUCER)}
      </p>
      <div className="flex gap-2">
        <Button loading={saving} size="sm" type="submit">
          <Trans>Save</Trans>
        </Button>
        <Button
          disabled={saving}
          onClick={() => {
            setText(DEFAULT_INSTANT_INTRO_TEXT);
            save("");
          }}
          size="sm"
          type="button"
          variant="outline"
        >
          <Trans>Use default</Trans>
        </Button>
      </div>
    </form>
  );
}
