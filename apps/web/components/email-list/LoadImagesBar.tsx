"use client";

import { Trans } from "@lingui/react/macro";
import { ImageOffIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useUpdateRemoteImagesSetting } from "@/hooks/useUpdateRemoteImagesSetting";

/** Shown on a message whose remote images the "Ask" setting held back. */
export function LoadImagesBar({ onLoad }: { onLoad: () => void }) {
  const updateSetting = useUpdateRemoteImagesSetting();

  return (
    <div
      className="mb-2 flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-1.5 text-muted-foreground text-xs"
      data-testid="load-images-bar"
    >
      <ImageOffIcon className="size-3.5 shrink-0" />
      <span className="flex-1">
        <Trans>Images in this message are hidden.</Trans>
      </span>
      <Button
        className="h-6 px-2 text-xs"
        onClick={onLoad}
        size="sm"
        variant="outline"
      >
        <Trans>Load images</Trans>
      </Button>
      <Button
        className="h-6 px-2 text-xs"
        onClick={() => {
          onLoad();
          updateSetting("ALWAYS");
        }}
        size="sm"
        variant="ghost"
      >
        <Trans>Always load</Trans>
      </Button>
    </div>
  );
}
