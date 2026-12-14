"use client";

import { useState, useTransition } from "react";
import { Trans, useLingui } from "@lingui/react/macro";
import { Copy, ExternalLink, Link2, Settings2, Zap } from "lucide-react";
import { useAction } from "next-safe-action/hooks";
import { useForm, type SubmitHandler } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import type { z } from "zod";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CardBasic } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/Input";
import { LoadingContent } from "@/components/LoadingContent";
import { SettingCard } from "@/components/SettingCard";
import { Skeleton } from "@/components/ui/skeleton";
import { toastError, toastSuccess } from "@/components/Toast";
import { useBookingLinksEnabled } from "@/hooks/useFeatureFlags";
import { useBookingLinks } from "@/hooks/useBookingLinks";
import { useCalendars } from "@/hooks/useCalendars";
import { useProductAnalytics } from "@/hooks/useProductAnalytics";
import { useAccount } from "@/providers/EmailAccountProvider";
import { getActionErrorMessage } from "@/utils/error";
import {
  createBookingLinkAction,
  updateBookingLinkAction,
} from "@/utils/actions/booking";
import { updateCalendarBookingLinkAction } from "@/utils/actions/calendar";
import { updateBookingLinkBody } from "@/utils/actions/calendar.validation";
import { getBookingLinkSlugSuggestion } from "@/utils/booking/slug";
import { ConfigureBookingLinkDialog } from "./ConfigureBookingLinkDialog";
import { CreateBookingLinkDialog } from "./CreateBookingLinkDialog";

type BookingLink = NonNullable<
  ReturnType<typeof useBookingLinks>["data"]
>["bookingLinks"][number];

export function BookingLinksSection() {
  const bookingLinksEnabled = useBookingLinksEnabled();

  if (bookingLinksEnabled) return <BookingLinksWithInboxZeroLink />;

  return (
    <section className="space-y-3">
      <CalendarBookingLinkCard />
    </section>
  );
}

function BookingLinksWithInboxZeroLink() {
  const { data } = useBookingLinks();
  const hasActiveInboxZeroLink = Boolean(
    data?.bookingLinks.some((bookingLink) => bookingLink.isActive),
  );

  return (
    <section className="space-y-3">
      <InboxZeroBookingLinkPanel />
      <CalendarBookingLinkCard
        disabledByInboxZeroLink={hasActiveInboxZeroLink}
      />
    </section>
  );
}

function InboxZeroBookingLinkPanel() {
  const { t } = useLingui();
  const { emailAccountId, emailAccount } = useAccount();
  const { data, isLoading, error, mutate } = useBookingLinks();
  const [configureLinkId, setConfigureLinkId] = useState<string | null>(null);
  const [isRefreshing, startRefresh] = useTransition();
  const [createOpen, setCreateOpen] = useState(false);

  const link = data?.bookingLinks[0] ?? null;
  const configureLink =
    data?.bookingLinks.find(
      (bookingLink) => bookingLink.id === configureLinkId,
    ) ?? null;
  const defaultName = emailAccount?.name?.trim() || null;
  const defaultTitle = "Booking link";
  const defaultSlug = getBookingLinkSlugSuggestion(defaultName);

  const { executeAsync: createLink, isExecuting: isCreating } = useAction(
    createBookingLinkAction.bind(null, emailAccountId),
    {
      onSuccess: () => {
        toastSuccess({ description: t`Booking link created` });
      },
      onError: (actionError) => {
        toastError({
          description: getActionErrorMessage(
            actionError.error,
            t`Failed to create booking link`,
          ),
        });
      },
    },
  );

  const { execute: toggleActive, isExecuting: isToggling } = useAction(
    updateBookingLinkAction.bind(null, emailAccountId),
    {
      onSuccess: () => mutate(),
      onError: (actionError) => {
        toastError({
          description: getActionErrorMessage(
            actionError.error,
            t`Failed to update booking link`,
          ),
        });
      },
    },
  );

  const handleToggle = (next: boolean) => {
    if (!link) return;
    toggleActive({ id: link.id, isActive: next });
  };

  return (
    <>
      <LoadingContent
        loading={isLoading}
        error={error}
        loadingComponent={<Skeleton className="h-32 w-full rounded-xl" />}
      >
        {link ? (
          <ActiveLinkCard
            link={link}
            isToggling={isToggling}
            isRefreshing={isRefreshing}
            onToggle={handleToggle}
            onConfigure={() => {
              setConfigureLinkId(link.id);
            }}
          />
        ) : (
          <EmptyLinkCard onCreate={() => setCreateOpen(true)} />
        )}
      </LoadingContent>

      {createOpen ? (
        <CreateBookingLinkDialog
          key={defaultSlug}
          data={data}
          defaultTitle={defaultTitle}
          defaultSlug={defaultSlug}
          onClose={() => setCreateOpen(false)}
          onCreate={async (input) => {
            const result = await createLink(input);
            const newLinkId = result?.data?.id;
            if (!newLinkId) return;

            setCreateOpen(false);
            setConfigureLinkId(newLinkId);
            await mutate();
          }}
          isCreating={isCreating}
        />
      ) : null}

      {configureLink ? (
        <ConfigureBookingLinkDialog
          link={configureLink}
          onClose={() => {
            setConfigureLinkId(null);
          }}
          onSaved={() => {
            startRefresh(async () => {
              await mutate();
            });
            setConfigureLinkId(null);
          }}
        />
      ) : null}
    </>
  );
}

function CalendarBookingLinkCard({
  disabledByInboxZeroLink = false,
}: {
  disabledByInboxZeroLink?: boolean;
}) {
  const { t } = useLingui();
  const { emailAccountId } = useAccount();
  const analytics = useProductAnalytics("calendars");
  const { data, isLoading, error, mutate } = useCalendars();
  const calendarBookingLink = data?.calendarBookingLink || null;

  const { execute, isExecuting } = useAction(
    updateCalendarBookingLinkAction.bind(null, emailAccountId),
    {
      onSuccess: () => {
        analytics.captureAction("calendar_booking_link_saved", {
          had_existing_booking_link: Boolean(calendarBookingLink),
        });
        toastSuccess({ description: t`Booking link updated!` });
        mutate();
      },
    },
  );

  const onSubmit: SubmitHandler<z.infer<typeof updateBookingLinkBody>> = (
    formData,
  ) => {
    if (disabledByInboxZeroLink) return;

    analytics.captureAction("calendar_booking_link_save_started", {
      has_booking_link: Boolean(formData.bookingLink),
    });
    execute(formData);
  };

  return (
    <SettingCard
      title={t`Calendar Booking Link`}
      description={t`Your booking link for the AI to share when scheduling meetings`}
      collapseOnMobile
      right={
        <LoadingContent
          loading={isLoading}
          error={error}
          loadingComponent={<Skeleton className="h-10 w-80" />}
        >
          {disabledByInboxZeroLink ? (
            <span className="text-sm text-muted-foreground">
              <Trans>Using Inbox Zero booking link</Trans>
            </span>
          ) : data ? (
            <CalendarBookingLinkForm
              key={calendarBookingLink || "empty"}
              bookingLink={calendarBookingLink}
              isExecuting={isExecuting}
              onSubmit={onSubmit}
            />
          ) : null}
        </LoadingContent>
      }
    />
  );
}

function CalendarBookingLinkForm({
  bookingLink,
  isExecuting,
  onSubmit,
}: {
  bookingLink: string | null;
  isExecuting: boolean;
  onSubmit: SubmitHandler<z.infer<typeof updateBookingLinkBody>>;
}) {
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<z.infer<typeof updateBookingLinkBody>>({
    resolver: zodResolver(updateBookingLinkBody),
    defaultValues: { bookingLink: bookingLink || "" },
  });

  return (
    <form
      onSubmit={handleSubmit(onSubmit)}
      className="flex flex-col gap-2 sm:flex-row sm:items-center w-full md:w-auto"
    >
      <div className="w-full sm:w-80">
        <Input
          type="url"
          name="bookingLink"
          placeholder="https://cal.com/your-link"
          registerProps={register("bookingLink")}
          error={errors.bookingLink}
        />
      </div>
      <Button
        type="submit"
        loading={isExecuting}
        size="sm"
        className="w-full sm:w-auto"
      >
        <Trans>Save</Trans>
      </Button>
    </form>
  );
}

function EmptyLinkCard({ onCreate }: { onCreate: () => void }) {
  return (
    <CardBasic className="px-4 py-4">
      <div className="mb-1 flex items-center gap-2">
        <h3 className="font-medium">
          <Trans>Booking link</Trans>
        </h3>
        <Badge variant="info" size="xs">
          <Trans>New</Trans>
        </Badge>
      </div>
      <p className="mb-4 text-sm text-muted-foreground">
        <Trans>
          Create a link people can use to book time on your calendar.
        </Trans>
      </p>
      <Button onClick={onCreate} Icon={Zap}>
        <Trans>Create booking link</Trans>
      </Button>
    </CardBasic>
  );
}

function ActiveLinkCard({
  link,
  isToggling,
  isRefreshing,
  onToggle,
  onConfigure,
}: {
  link: BookingLink;
  isToggling: boolean;
  isRefreshing: boolean;
  onToggle: (next: boolean) => void;
  onConfigure: () => void;
}) {
  const { t } = useLingui();
  const publicUrl =
    typeof window !== "undefined"
      ? `${window.location.origin}/book/${link.slug}`
      : `/book/${link.slug}`;
  const displayUrl = stripScheme(publicUrl);
  const isActive = link.isActive;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(publicUrl);
      toastSuccess({ description: t`Booking link copied` });
    } catch {
      toastError({ description: t`Failed to copy booking link` });
    }
  };

  return (
    <CardBasic className="px-4 py-4">
      <div className="mb-3 flex items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h3 className="font-medium">
              <Trans>Booking link</Trans>
            </h3>
            {!isActive ? (
              <Badge variant="muted" size="sm">
                <span className="size-1.5 rounded-full bg-muted-foreground/60" />
                <Trans>Inactive</Trans>
              </Badge>
            ) : null}
          </div>
          <p className="text-sm text-muted-foreground">
            <Trans>Used by our AI to schedule appointments over email.</Trans>
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Switch
            checked={isActive}
            disabled={isToggling}
            onCheckedChange={onToggle}
            aria-label={t`Toggle booking link`}
          />
          <Button
            variant="outline"
            size="sm"
            Icon={Settings2}
            disabled={isRefreshing}
            onClick={onConfigure}
          >
            <Trans>Configure</Trans>
          </Button>
        </div>
      </div>

      <div
        className={`flex items-center gap-2.5 rounded-lg border px-3 py-2 ${
          isActive
            ? "bg-muted/40"
            : "border-dashed bg-muted/30 text-muted-foreground"
        }`}
      >
        <Link2 className="size-3.5 shrink-0 text-muted-foreground" />
        <span
          className={`flex-1 truncate font-mono text-xs ${
            isActive ? "text-foreground" : "text-muted-foreground"
          }`}
        >
          {displayUrl}
        </span>
        {isActive ? (
          <>
            <button
              type="button"
              onClick={handleCopy}
              className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-background hover:text-foreground"
              aria-label={t`Copy booking link`}
              title={t`Copy booking link`}
            >
              <Copy className="size-4" />
            </button>
            <a
              href={publicUrl}
              target="_blank"
              rel="noreferrer"
              className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-background hover:text-foreground"
              aria-label={t`Open booking link`}
              title={t`Open booking link`}
            >
              <ExternalLink className="size-4" />
            </a>
          </>
        ) : (
          <span className="text-[11px] text-muted-foreground">
            <Trans>not live</Trans>
          </span>
        )}
      </div>
    </CardBasic>
  );
}

function stripScheme(url: string) {
  return url.replace(/^https?:\/\//, "");
}
