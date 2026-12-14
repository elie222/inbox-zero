"use client";

import Image from "next/image";
import { useSWRConfig } from "swr";
import { bookingLinksKey } from "@/hooks/useBookingLinks";
import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { toastError } from "@/components/Toast";
import { getActionErrorMessage } from "@/utils/error";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Trash2Icon,
  XCircle,
  ChevronDown,
  MoreHorizontalIcon,
} from "lucide-react";
import { CalendarList } from "./CalendarList";
import { useAction } from "next-safe-action/hooks";
import {
  disconnectCalendarAction,
  toggleCalendarAction,
} from "@/utils/actions/calendar";
import { useAccount } from "@/providers/EmailAccountProvider";
import { useCalendars } from "@/hooks/useCalendars";
import { useState } from "react";
import type { GetCalendarsResponse } from "@/app/api/user/calendars/route";
import { TypographyP } from "@/components/Typography";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Separator } from "@/components/ui/separator";

type CalendarConnection = GetCalendarsResponse["connections"][0];

interface CalendarConnectionCardProps {
  connection: CalendarConnection;
}

const getProviderInfo = (provider: string) => {
  const providers = {
    microsoft: {
      name: "Microsoft Calendar",
      icon: "/images/product/outlook-calendar.svg",
      alt: "Microsoft Calendar",
    },
    google: {
      name: "Google Calendar",
      icon: "/images/product/google-calendar.svg",
      alt: "Google Calendar",
    },
  };

  return providers[provider as keyof typeof providers] || providers.google;
};

export function CalendarConnectionCard({
  connection,
}: CalendarConnectionCardProps) {
  const { t } = useLingui();
  const { emailAccountId } = useAccount();
  const { data, mutate } = useCalendars();
  const { mutate: revalidate } = useSWRConfig();
  const [optimisticUpdates, setOptimisticUpdates] = useState<
    Record<string, boolean>
  >({});
  const [isOpen, setIsOpen] = useState(false);

  const providerInfo = getProviderInfo(connection.provider);

  const calendars = connection.calendars || [];
  const enabledCalendars = calendars.filter((cal) => {
    const optimisticValue = optimisticUpdates[cal.id];
    return optimisticValue !== undefined ? optimisticValue : cal.isEnabled;
  });

  const enabledCount = enabledCalendars.length;
  // English keeps "calendars" for one too: e2e specs select "1 of 1 calendars".
  const selectedSummary = t`${plural(calendars.length, {
    one: `${enabledCount} of # calendars selected for availability`,
    other: `${enabledCount} of # calendars selected for availability`,
  })}`;

  const { execute: executeDisconnect, isExecuting: isDisconnecting } =
    useAction(disconnectCalendarAction.bind(null, emailAccountId), {
      onSuccess: async () => {
        await Promise.all([mutate(), revalidate(bookingLinksKey)]);
      },
      onError: ({ error }) => {
        toastError({
          description: getActionErrorMessage(error, t`Failed to disconnect`),
        });
      },
    });
  const { execute: executeToggle } = useAction(
    toggleCalendarAction.bind(null, emailAccountId),
    {
      onSuccess: async () => {
        await revalidate(bookingLinksKey);
      },
    },
  );

  const handleDisconnect = () => {
    if (
      confirm(
        t`Are you sure you want to disconnect this calendar? This will remove all associated calendars.`,
      )
    ) {
      executeDisconnect({ connectionId: connection.id });
    }
  };

  const handleToggleCalendar = async (
    calendarId: string,
    isEnabled: boolean,
  ) => {
    setOptimisticUpdates((prev) => ({ ...prev, [calendarId]: isEnabled }));

    if (data) {
      mutate(
        {
          ...data,
          connections: data.connections.map((conn) =>
            conn.id === connection.id
              ? {
                  ...conn,
                  calendars:
                    conn.calendars?.map((cal) =>
                      cal.id === calendarId ? { ...cal, isEnabled } : cal,
                    ) || [],
                }
              : conn,
          ),
        },
        false,
      );
    }

    try {
      executeToggle({ calendarId, isEnabled });

      setOptimisticUpdates((prev) => {
        const { [calendarId]: _, ...rest } = prev;
        return rest;
      });
    } catch {
      setOptimisticUpdates((prev) => {
        const { [calendarId]: _, ...rest } = prev;
        return rest;
      });
    } finally {
      mutate();
    }
  };

  // TODO: use card - sm variant once we merge the big pr
  return (
    <Card>
      <CardHeader className="p-4">
        <div className="flex items-center justify-between gap-2 sm:gap-0">
          <div className="flex min-w-0 items-center gap-3 max-sm:flex-1">
            <Image
              src={providerInfo.icon}
              alt={providerInfo.alt}
              width={32}
              height={32}
              className="shrink-0"
              unoptimized
            />
            <div className="min-w-0">
              <CardTitle className="text-lg">{providerInfo.name}</CardTitle>
              <CardDescription className="flex items-center gap-2">
                <span className="truncate">{connection.email}</span>
                {!connection.isConnected && (
                  <div className="flex shrink-0 items-center gap-1 text-red-600">
                    <XCircle className="h-3 w-3" />
                    <span className="text-xs">
                      <Trans>Disconnected</Trans>
                    </span>
                  </div>
                )}
              </CardDescription>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  aria-label={t`Calendar options`}
                  disabled={isDisconnecting}
                  variant="ghostMuted"
                  size="iconSm"
                >
                  <MoreHorizontalIcon className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  onSelect={(e) => {
                    e.preventDefault();
                    handleDisconnect();
                  }}
                  className="text-destructive focus:text-destructive"
                >
                  <Trash2Icon className="mr-2 size-4" />
                  <Trans>Disconnect</Trans>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      </CardHeader>
      <Separator className="mb-4" />
      <CardContent className="p-4 pt-0">
        {calendars.length > 0 ? (
          <Collapsible open={isOpen} onOpenChange={setIsOpen}>
            <CollapsibleTrigger asChild>
              <button
                type="button"
                className="flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground transition-colors w-full text-left"
              >
                <span>{selectedSummary}</span>
                <ChevronDown
                  className={`h-4 w-4 transition-transform ${
                    isOpen ? "rotate-180" : ""
                  }`}
                />
              </button>
            </CollapsibleTrigger>
            <CollapsibleContent className="mt-4 space-y-4">
              <CalendarList
                calendars={calendars.map((cal) => ({
                  ...cal,
                  isEnabled:
                    optimisticUpdates[cal.id] !== undefined
                      ? optimisticUpdates[cal.id]
                      : cal.isEnabled,
                }))}
                onToggleCalendar={handleToggleCalendar}
              />
            </CollapsibleContent>
          </Collapsible>
        ) : (
          <TypographyP className="text-sm">
            <Trans>
              No calendars found. Your calendars will be synced automatically.
            </Trans>
          </TypographyP>
        )}
      </CardContent>
    </Card>
  );
}
