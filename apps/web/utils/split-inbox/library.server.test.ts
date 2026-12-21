import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { MailSplitFilterKind } from "@/generated/prisma/enums";
import { createMockEmailProvider } from "@/utils/__mocks__/email-provider";
import { REMINDER_LABEL } from "@/utils/label";
import { getMailSettings } from "@/utils/split-inbox/settings.server";
import { createMailSplitOrThrow } from "@/utils/split-inbox/splits.server";
import {
  createMailSplitFromPreset,
  getMailSplitPresets,
} from "./library.server";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/split-inbox/settings.server", () => ({
  getMailSettings: vi.fn(),
}));
vi.mock("@/utils/split-inbox/splits.server", () => ({
  createMailSplitOrThrow: vi.fn(),
}));
vi.mock("@/utils/rule/toggle-rule", () => ({ toggleRule: vi.fn() }));

const logger = createTestLogger();

describe("Reminders split preset", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getMailSettings).mockResolvedValue({ splits: [] } as never);
  });

  it("is offered before the Reminder label exists", async () => {
    const provider = createMockEmailProvider({
      getLabels: vi.fn().mockResolvedValue([]),
    });

    const presets = await getMailSplitPresets({
      emailAccountId: "account",
      emailProvider: provider,
    });

    expect(presets.find((preset) => preset.presetId === "Reminders")).toEqual(
      expect.objectContaining({
        filters: [],
        createsLabel: REMINDER_LABEL,
        added: false,
      }),
    );
  });

  it("creates the label, then the split that filters on it", async () => {
    const provider = createMockEmailProvider({
      getLabels: vi.fn().mockResolvedValue([]),
      getLabelByName: vi.fn().mockResolvedValue(null),
      createLabel: vi
        .fn()
        .mockResolvedValue({ id: "label-new", name: REMINDER_LABEL }),
    });

    await createMailSplitFromPreset({
      emailAccountId: "account",
      emailProvider: provider,
      presetId: "Reminders",
      logger,
    });

    expect(provider.createLabel).toHaveBeenCalledWith(REMINDER_LABEL);
    expect(createMailSplitOrThrow).toHaveBeenCalledWith({
      emailAccountId: "account",
      name: "Reminders",
      filters: [{ kind: MailSplitFilterKind.LABEL, value: "label-new" }],
      matchAll: true,
    });
  });

  it("uses the existing label when a reminder already returned", async () => {
    const provider = createMockEmailProvider({
      getLabels: vi
        .fn()
        .mockResolvedValue([
          { id: "label-old", name: REMINDER_LABEL, type: "user" },
        ]),
    });

    await createMailSplitFromPreset({
      emailAccountId: "account",
      emailProvider: provider,
      presetId: "Reminders",
      logger,
    });

    expect(provider.createLabel).not.toHaveBeenCalled();
    expect(createMailSplitOrThrow).toHaveBeenCalledWith(
      expect.objectContaining({
        filters: [{ kind: MailSplitFilterKind.LABEL, value: "label-old" }],
      }),
    );
  });
});
