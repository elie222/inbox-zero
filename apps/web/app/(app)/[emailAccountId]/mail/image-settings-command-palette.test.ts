import { setupI18n } from "@lingui/core";
import { describe, expect, it, vi } from "vitest";
import { buildImageSettingsCommandPalette } from "./image-settings-command-palette";

const i18n = setupI18n({ locale: "en", messages: { en: {} } });

describe("buildImageSettingsCommandPalette", () => {
  it("offers Always, Ask and Never, marking the current one", () => {
    const commands = buildImageSettingsCommandPalette({
      current: "ASK",
      onSelect: vi.fn(),
      i18n,
    });

    expect(
      commands.map(({ id, label, description }) => ({
        id,
        label,
        description,
      })),
    ).toEqual([
      {
        id: "image-settings-always",
        label: "Always load images",
        description: "Tracking pixels stay blocked",
      },
      {
        id: "image-settings-ask",
        label: "Ask before loading images",
        description: "Current",
      },
      {
        id: "image-settings-never",
        label: "Never load images",
        description: undefined,
      },
    ]);
    expect(commands[1].icon).toBeDefined();
    expect(commands[0].icon).toBeUndefined();
  });

  it("saves the chosen setting", () => {
    const onSelect = vi.fn();
    const commands = buildImageSettingsCommandPalette({
      current: "ALWAYS",
      onSelect,
      i18n,
    });

    commands.find((command) => command.id === "image-settings-never")?.action();

    expect(onSelect).toHaveBeenCalledWith("NEVER");
  });
});
