"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { FileIcon, LinkIcon, MailIcon } from "lucide-react";
import { useMemo } from "react";
import { isPreviewableAttachment } from "@inboxzero/mail-ui/image-preview";
import { useAttachmentPreview } from "@/components/email-list/AttachmentPreview";
import {
  getLinkDisplayText,
  getMessageLinks,
} from "@/components/email-list/message-links";
import type { ThreadMessage } from "@/components/email-list/types";
import { toastError } from "@/components/Toast";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useAccount } from "@/providers/EmailAccountProvider";
import {
  fetchAttachment,
  getAttachmentUrl,
  saveBlob,
} from "@/utils/attachments/download";

type Attachment = NonNullable<ThreadMessage["attachments"]>[number];

/**
 * Superhuman's Open links & attachments (⌘O): every link and attachment of the
 * focused message in one keyboard list. Enter opens a link in a new tab the
 * way clicking it in the message does, and previews or downloads a file.
 */
export function LinksAndAttachmentsDialog({
  message,
  onClose,
}: {
  message: ThreadMessage;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const { emailAccountId } = useAccount();
  const openPreview = useAttachmentPreview();
  const attachments = message.attachments ?? [];
  const links = useMemo(() => getMessageLinks(message), [message]);

  const toPreview = (attachment: Attachment) => ({
    filename: attachment.filename,
    mimeType: attachment.mimeType,
    size: attachment.size,
    url: getAttachmentUrl({
      accountId: emailAccountId,
      messageId: message.id,
      attachmentId: attachment.attachmentId,
    }),
    emailAccountId,
  });

  const openAttachment = async (attachment: Attachment) => {
    onClose();
    if (isPreviewableAttachment(attachment)) {
      const previewable = attachments.filter(isPreviewableAttachment);
      openPreview({
        items: previewable.map(toPreview),
        index: previewable.indexOf(attachment),
      });
      return;
    }
    try {
      const blob = await fetchAttachment({
        url: toPreview(attachment).url,
        emailAccountId,
      });
      saveBlob(blob, attachment.filename);
    } catch {
      toastError({ description: t`Failed to download attachment` });
    }
  };

  const openLink = (url: string) => {
    onClose();
    window.open(url, "_blank", "noopener,noreferrer");
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        aria-describedby={undefined}
        className="gap-0 overflow-hidden p-0 sm:max-w-lg"
        hideCloseButton
        onEscapeKeyDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          // Cmd+O again closes the list rather than the browser's Open File.
          if (
            (event.metaKey || event.ctrlKey) &&
            !event.shiftKey &&
            !event.altKey &&
            event.key.toLowerCase() === "o"
          ) {
            event.preventDefault();
            onClose();
          }
        }}
      >
        <DialogTitle className="sr-only">
          <Trans>Open links & attachments</Trans>
        </DialogTitle>
        <Command className="[&_[cmdk-input-wrapper]>svg]:hidden">
          <CommandInput
            aria-label={t`Search links and attachments`}
            placeholder={t`Open link or attachment…`}
          />
          <CommandList className="max-h-96">
            <CommandEmpty>
              {attachments.length || links.length ? (
                <Trans>No matching links or attachments.</Trans>
              ) : (
                <Trans>This message has no links or attachments.</Trans>
              )}
            </CommandEmpty>
            {attachments.length > 0 && (
              <CommandGroup heading={t`Attachments`}>
                {attachments.map((attachment) => (
                  <CommandItem
                    key={attachment.attachmentId}
                    value={`attachment:${attachment.attachmentId}`}
                    keywords={[attachment.filename]}
                    onSelect={() => openAttachment(attachment)}
                  >
                    <FileIcon className="size-4 shrink-0 text-muted-foreground" />
                    <span className="truncate">{attachment.filename}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
            {links.length > 0 && (
              <CommandGroup heading={t`Links`}>
                {links.map((link) => (
                  <CommandItem
                    key={link.url}
                    value={`link:${link.url}`}
                    keywords={[link.label, link.url]}
                    onSelect={() => openLink(link.url)}
                  >
                    {link.url.startsWith("mailto:") ? (
                      <MailIcon className="size-4 shrink-0 text-muted-foreground" />
                    ) : (
                      <LinkIcon className="size-4 shrink-0 text-muted-foreground" />
                    )}
                    <span className="min-w-0 flex-1 truncate">
                      {link.label}
                    </span>
                    {link.label !== getLinkDisplayText(link.url) && (
                      <span className="max-w-[40%] shrink-0 truncate text-muted-foreground text-xs">
                        {getLinkDisplayText(link.url)}
                      </span>
                    )}
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
