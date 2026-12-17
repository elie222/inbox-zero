import type { I18n } from "@lingui/core";
import { t } from "@lingui/core/macro";
import { CheckIcon } from "lucide-react";
import type { Command } from "@/lib/commands/types";
import type { RemoteImagesSetting } from "@/utils/email/remote-images";

/**
 * The ⌘K "Image Settings" page: Always load, Ask, or Never load remote
 * images. The current choice carries a check. Tracking pixels are blocked in
 * every mode, which the Always option says.
 */
export function buildImageSettingsCommandPalette({
  current,
  onSelect,
  i18n,
}: {
  current: RemoteImagesSetting | undefined;
  onSelect: (setting: RemoteImagesSetting) => void;
  i18n: I18n;
}): Command[] {
  const options: { setting: RemoteImagesSetting; label: string }[] = [
    { setting: "ALWAYS", label: t(i18n)`Always load images` },
    { setting: "ASK", label: t(i18n)`Ask before loading images` },
    { setting: "NEVER", label: t(i18n)`Never load images` },
  ];

  return options.map(({ setting, label }, index) => {
    const isCurrent = setting === current;
    let description: string | undefined;
    if (isCurrent) description = t(i18n)`Current`;
    else if (setting === "ALWAYS")
      description = t(i18n)`Tracking pixels stay blocked`;

    return {
      id: `image-settings-${setting.toLowerCase()}`,
      label,
      description,
      icon: isCurrent ? CheckIcon : undefined,
      section: "settings",
      priority: index,
      keywords: ["images", "pictures", "remote", setting.toLowerCase()],
      action: () => onSelect(setting),
    };
  });
}
