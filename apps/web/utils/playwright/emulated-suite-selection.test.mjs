import path from "node:path";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, expect, test } from "vitest";
import {
  fullSuites,
  selectChangedPlaywrightTargets,
} from "./emulated-suite-selection.mjs";
import {
  assignPlaywrightProviders,
  batchPlaywrightTargets,
  expandPlaywrightTargets,
} from "./emulated-suite-targets.mjs";

const appRoot = path.resolve(import.meta.dirname, "../..");

describe("emulated Playwright suite selection", () => {
  test.each([
    {
      files: ["outlook/mailbox-sync.ts", "outlook/mailbox-sync.test.ts"],
      suites: ["mail"],
    },
    {
      files: [
        "email/microsoft.ts",
        "outlook/message.ts",
        "outlook/page-token.ts",
        "outlook/folders.ts",
        "outlook/assistant-search.ts",
      ],
      suites: ["mail", "automation", "chat"],
    },
    {
      files: [
        "actions/assistant-chat-confirmation.ts",
        "ai/assistant/chat-inbox-tools.ts",
      ],
      suites: ["chat", "channels"],
    },
    {
      files: [
        "actions/automation-jobs.ts",
        "actions/automation-jobs.helpers.ts",
      ],
      suites: ["automation", "channels", "chat", "settings"],
    },
    {
      files: ["organizations/rules.ts"],
      suites: ["automation", "channels", "chat", "settings"],
    },
  ])("keeps browser coverage for isolated backend changes to $files", ({
    files,
    suites,
  }) => {
    const selection = selectChangedPlaywrightTargets(
      files.map((file) => `apps/web/utils/${file}`).join("\n"),
      appRoot,
    );
    expect(selection.runFullSuite).toBe(false);
    expect(selection.targetFiles.sort()).toEqual(
      suites.map((suite) => `__tests__/playwright/emulated/${suite}`).sort(),
    );
  });

  test("preserves every Microsoft batch and shared Google scenarios for Outlook pagination", () => {
    const selection = selectChangedPlaywrightTargets(
      "apps/web/utils/outlook/page-token.ts\napps/web/utils/email/microsoft.ts",
      appRoot,
    );
    const batches = batchPlaywrightTargets(
      expandPlaywrightTargets(selection.targetFiles, appRoot),
    );
    const selected = assignPlaywrightProviders(
      batches,
      selection.googleMailSpecs,
    );
    const microsoft = (batch) => batch.provider === "microsoft";
    expect(selected.filter(microsoft)).toEqual(
      assignPlaywrightProviders(batches).filter(microsoft),
    );
    const google = selected
      .filter(({ provider }) => provider === "google")
      .flatMap(({ paths }) => paths);
    expect(google).toContain(
      "__tests__/playwright/emulated/mail/search.spec.ts",
    );
    expect(google).toContain(
      "__tests__/playwright/emulated/chat/mail-screen.spec.ts",
    );
    expect(google).not.toContain(
      "__tests__/playwright/emulated/mail/compose-and-reply.spec.ts",
    );
    expect(
      assignPlaywrightProviders(batches, ["mail/missing.spec.ts"]),
    ).toEqual(assignPlaywrightProviders(batches));
  });

  test.each([
    "apps/web/utils/outlook/unrecognized.ts",
    "apps/web/utils/outlook/oauth.ts",
    "apps/web/components/SideNavWithTopNav.tsx",
    "apps/web/utils/actions/assistant-chat-confirmation.ts",
    "apps/web/__tests__/playwright/emulated/chat/mail-screen.spec.ts",
    "packages/unknown/src/file.ts",
  ])("keeps normal shared coverage for a mixed Outlook change with %s", (other) => {
    const selection = selectChangedPlaywrightTargets(
      `apps/web/utils/email/microsoft.ts\n${other}`,
      appRoot,
    );
    expect(selection.googleMailSpecs).toBeUndefined();
    if (!selection.runFullSuite) {
      expect(selection.targetFiles).toEqual(
        expect.arrayContaining(
          fullSuites.map((suite) => `__tests__/playwright/emulated/${suite}`),
        ),
      );
    }
  });

  test("falls back when a mapped backend file was deleted", () => {
    withFeatureFixture((root) => {
      expect(
        selectChangedPlaywrightTargets(
          "apps/web/utils/email/microsoft.ts",
          root,
        ).runFullSuite,
      ).toBe(true);
    });
  });

  test.each([
    "packages/mail-core/src/engine.ts",
    "packages/mail-sqlite/src/store.ts",
    "packages/mail-react/src/use-mailbox-view.ts",
    "packages/mail-ui/src/MailApp.tsx",
    "packages/email-editor/src/web/EmailEditor.tsx",
    "apps/desktop/src/mail-engine/owner.ts",
  ])("selects all mail scenarios for shared runtime changes: %s", (file) => {
    const selection = selectChangedPlaywrightTargets(file, appRoot);
    expect(selection.runFullSuite).toBe(false);
    expect(selection.targetFiles).toContain(
      "__tests__/playwright/emulated/mail",
    );
  });
  test.each([
    "components/CommandK.tsx",
    "hooks/useCommandPaletteCommands.ts",
    "store/command-palette.ts",
  ])("selects explicit shared-feature coverage for %s", (file) => {
    const selection = selectChangedPlaywrightTargets(
      `apps/web/${file}`,
      appRoot,
    );
    expect(selection.runFullSuite).toBe(false);
    expect(selection.targetFiles.sort()).toEqual([
      "__tests__/playwright/emulated/mail/command-palette.spec.ts",
      "__tests__/playwright/emulated/mail/starring.spec.ts",
      "__tests__/playwright/emulated/mail/theme.spec.ts",
      "__tests__/playwright/emulated/settings/settings-dialog.spec.ts",
    ]);
  });

  test("unions shared-feature coverage with other changes in the same PR", () => {
    const selection = selectChangedPlaywrightTargets(
      [
        "apps/web/hooks/useCommandPaletteCommands.ts",
        "apps/web/app/(app)/[emailAccountId]/mail/ThreadList.tsx",
        "apps/web/__tests__/playwright/emulated/settings/settings-dialog.spec.ts",
      ].join("\n"),
      appRoot,
    );
    expect(
      expandPlaywrightTargets(selection.targetFiles, appRoot),
    ).toHaveLength(5);
    expect(selection.targetFiles).toContain(
      "__tests__/playwright/emulated/mail/layout.spec.ts",
    );
    expect(selection.reason).toContain("hooks/useCommandPaletteCommands.ts");
  });

  test("keeps broad coverage when a shared feature's test coverage is missing", () => {
    withFeatureFixture((root, write) => {
      write("app/layout.tsx", 'import "@/components/CommandK";');
      write("components/CommandK.tsx", "");
      const selection = selectChangedPlaywrightTargets(
        "apps/web/components/CommandK.tsx",
        root,
      );
      expect(selection.targetFiles).toEqual(
        fullSuites.map((suite) => `__tests__/playwright/emulated/${suite}`),
      );
    });
  });

  test("a shared-feature edit does not narrow other foundational changes", () => {
    const selection = selectChangedPlaywrightTargets(
      [
        "apps/web/hooks/useCommandPaletteCommands.ts",
        "apps/web/components/SideNavWithTopNav.tsx",
      ].join("\n"),
      appRoot,
    );
    expect(expandPlaywrightTargets(selection.targetFiles, appRoot)).toEqual(
      expandPlaywrightTargets(
        fullSuites.map((suite) => `__tests__/playwright/emulated/${suite}`),
        appRoot,
      ),
    );
  });

  test("selects the split and setup specs for split tab changes", () => {
    const selection = selectChangedPlaywrightTargets(
      "apps/web/app/(app)/[emailAccountId]/mail/SplitTabs.tsx",
      appRoot,
    );
    expect(selection.runFullSuite).toBe(false);
    expect(selection.targetFiles).toEqual([
      "__tests__/playwright/emulated/mail/mail-setup.spec.ts",
      "__tests__/playwright/emulated/mail/split-tabs.spec.ts",
    ]);
  });

  test.each([
    "apps/web/utils/team-comments/access.ts",
    "apps/web/prisma/schema.prisma",
    "apps/web/prisma/migrations/20261006120000_team_comments/migration.sql",
    "apps/web/utils/actions/organization.ts",
    "apps/web/utils/actions/user.ts",
    "apps/web/utils/user/delete.ts",
  ])("adds both team-comment flows to the existing selection for %s", (file) => {
    const selection = selectChangedPlaywrightTargets(file, appRoot);
    expect(selection.targetFiles).toEqual(
      expect.arrayContaining([
        "__tests__/playwright/emulated/mail/team-comments-access.spec.ts",
        "__tests__/playwright/emulated/mail/team-comments.spec.ts",
      ]),
    );
    if (
      file.endsWith("organization.ts") ||
      file.endsWith("user.ts") ||
      file.endsWith("delete.ts")
    ) {
      expect(selection.targetFiles).toContain(
        "__tests__/playwright/emulated/mail",
      );
    }
  });

  test("selects the mail area when the engine queue debug page changes", () => {
    const selection = selectChangedPlaywrightTargets(
      "apps/web/app/(app)/[emailAccountId]/debug/mail-queue/page.tsx",
      appRoot,
    );
    expect(selection).toMatchObject({
      runFullSuite: false,
      targetFiles: ["__tests__/playwright/emulated/mail"],
    });
  });

  test("follows nested feature imports and unions coverage across specs", () => {
    withFeatureFixture((root) => {
      const selection = selectChangedPlaywrightTargets(
        "apps/web/hooks/useFeature.ts",
        root,
      );
      expect(selection.targetFiles).toEqual([
        "__tests__/playwright/emulated/mail/first.spec.ts",
        "__tests__/playwright/emulated/mail/second.spec.ts",
      ]);
    });
  });

  test.each([
    "utils/feature.ts",
    "lib/feature.ts",
  ])("selects feature dependencies outside component directories: %s", (file) => {
    withFeatureFixture((root, write) => {
      write("hooks/useFeature.ts", `import "@/${file}";`);
      write(file, "");
      expect(
        selectChangedPlaywrightTargets(`apps/web/${file}`, root).targetFiles,
      ).toEqual([
        "__tests__/playwright/emulated/mail/first.spec.ts",
        "__tests__/playwright/emulated/mail/second.spec.ts",
      ]);
    });
  });

  test("keeps shared layout dependencies broad even with feature declarations", () => {
    withFeatureFixture((root, write) => {
      write("app/layout.tsx", 'import "@/hooks/useFeature";');
      expect(
        selectChangedPlaywrightTargets("apps/web/hooks/useFeature.ts", root)
          .targetFiles,
      ).toEqual(
        fullSuites.map((suite) => `__tests__/playwright/emulated/${suite}`),
      );
    });
  });

  test.each([
    "unknown.tsx",
    "MailShell.tsx",
    "deleted.tsx",
  ])("keeps area coverage for unowned or shared mail code: %s", (file) => {
    withFeatureFixture((root) => {
      const selection = selectChangedPlaywrightTargets(
        `apps/web/app/(app)/[emailAccountId]/mail/${file}`,
        root,
      );
      expect(selection.targetFiles).toEqual([
        "__tests__/playwright/emulated/mail",
      ]);
    });
  });

  test("does not narrow an area with a new, undeclared spec", () => {
    withFeatureFixture((root, write) => {
      write("__tests__/playwright/emulated/mail/new.spec.ts", "");
      expect(
        selectChangedPlaywrightTargets(
          "apps/web/app/(app)/[emailAccountId]/mail/First.tsx",
          root,
        ).targetFiles,
      ).toEqual(["__tests__/playwright/emulated/mail"]);
    });
  });

  test("does not narrow coverage when a declared entry point is missing", () => {
    withFeatureFixture((root) => {
      rmSync(path.join(root, "app/(app)/[emailAccountId]/mail/Second.tsx"));
      expect(
        selectChangedPlaywrightTargets(
          "apps/web/app/(app)/[emailAccountId]/mail/First.tsx",
          root,
        ).targetFiles,
      ).toEqual(["__tests__/playwright/emulated/mail"]);
    });
  });

  test.each([
    "null",
    "[]",
    "{",
  ])("falls back to the area for an invalid manifest: %s", (source) => {
    withFeatureFixture((root, write) => {
      write("__tests__/playwright/emulated/mail/coverage.json", source);
      expect(
        selectChangedPlaywrightTargets(
          "apps/web/app/(app)/[emailAccountId]/mail/First.tsx",
          root,
        ).targetFiles,
      ).toEqual(["__tests__/playwright/emulated/mail"]);
    });
  });

  test("preserves explicitly changed specs alongside selected features", () => {
    const selection = selectChangedPlaywrightTargets(
      [
        "apps/web/app/(app)/[emailAccountId]/mail/SplitTabs.tsx",
        "apps/web/__tests__/playwright/emulated/mail/reader-visuals.spec.ts",
      ].join("\n"),
      appRoot,
    );
    expect(selection.targetFiles).toEqual([
      "__tests__/playwright/emulated/mail/reader-visuals.spec.ts",
      "__tests__/playwright/emulated/mail/mail-setup.spec.ts",
      "__tests__/playwright/emulated/mail/split-tabs.spec.ts",
    ]);
  });
  test("selects a route's product area", () => {
    const selection = selectChangedPlaywrightTargets(
      "apps/web/app/(app)/[emailAccountId]/calendars/BookingLinksSection.tsx",
      appRoot,
    );

    expect(selection).toMatchObject({
      runFullSuite: false,
      targetFiles: ["__tests__/playwright/emulated/calendars"],
    });
  });

  const sendLaterTargets = [
    "__tests__/playwright/emulated/mail/compose-and-reply.spec.ts",
    "__tests__/playwright/emulated/mail/composer-editing.spec.ts",
    "__tests__/playwright/emulated/mail/latency-compose.spec.ts",
    "__tests__/playwright/emulated/mail/scheduled-replies.spec.ts",
    "__tests__/playwright/emulated/mail/send-later/presets.spec.ts",
  ];

  test.each([
    "DeliveryOptions.tsx",
    "delivery-times.ts",
  ])("focuses Send later coverage for %s", (file) => {
    const selection = selectChangedPlaywrightTargets(
      `apps/web/app/(app)/[emailAccountId]/compose/${file}`,
      appRoot,
    );
    expect(selection.runFullSuite).toBe(false);
    expect(selection.targetFiles.sort()).toEqual(sendLaterTargets);
  });

  test("keeps all mail coverage when one Send later target is missing", () => {
    withFeatureFixture((root, write) => {
      const file = "app/(app)/[emailAccountId]/compose/DeliveryOptions.tsx";
      write(file, "");
      for (const target of sendLaterTargets) {
        if (!target.endsWith("/composer-editing.spec.ts")) write(target, "");
      }
      expect(
        selectChangedPlaywrightTargets(`apps/web/${file}`, root).targetFiles,
      ).toEqual(["__tests__/playwright/emulated/mail"]);
    });
  });

  test("includes changes outside Send later alongside the focused specs", () => {
    const settings =
      "__tests__/playwright/emulated/settings/settings-dialog.spec.ts";
    const selection = selectChangedPlaywrightTargets(
      [
        "apps/web/app/(app)/[emailAccountId]/compose/delivery-times.ts",
        `apps/web/${settings}`,
      ].join("\n"),
      appRoot,
    );
    expect(selection.targetFiles.sort()).toEqual([
      ...sendLaterTargets,
      settings,
    ]);
  });

  test("keeps compose changes in the mail area", () => {
    const selection = selectChangedPlaywrightTargets(
      "apps/web/app/(app)/[emailAccountId]/compose/ComposeEmailForm.tsx",
      appRoot,
    );

    expect(selection).toMatchObject({
      runFullSuite: false,
      targetFiles: ["__tests__/playwright/emulated/mail"],
    });
  });

  test("uses imports to select every area affected by a shared hook", () => {
    const selection = selectChangedPlaywrightTargets(
      "apps/web/hooks/useCalendars.ts",
      appRoot,
    );

    expect(selection.runFullSuite).toBe(false);
    expect(selection.targetFiles).toEqual([
      "__tests__/playwright/emulated/calendars",
      "__tests__/playwright/emulated/meetings",
    ]);
  });

  test("runs only a changed spec when product code did not change", () => {
    const spec = "__tests__/playwright/emulated/mail/command-palette.spec.ts";
    const selection = selectChangedPlaywrightTargets(
      `apps/web/${spec}`,
      appRoot,
    );

    expect(selection).toMatchObject({
      runFullSuite: false,
      targetFiles: [spec],
    });
  });

  test("runs all cleanup specs when their shared helper changes", () => {
    const selection = selectChangedPlaywrightTargets(
      "apps/web/__tests__/playwright/emulated/cleanup/cleanup-test-helpers.ts",
      appRoot,
    );

    expect(selection.runFullSuite).toBe(false);
    expect(selection.targetFiles).toEqual([
      "__tests__/playwright/emulated/cleanup/analytics.spec.ts",
      "__tests__/playwright/emulated/cleanup/bulk-archive.spec.ts",
      "__tests__/playwright/emulated/cleanup/bulk-unsubscribe.spec.ts",
    ]);
  });

  test("keeps shared Playwright infrastructure on the full suite", () => {
    const selection = selectChangedPlaywrightTargets(
      "apps/web/__tests__/playwright/emulated/playwright-test.ts",
      appRoot,
    );

    expect(selection.runFullSuite).toBe(true);
    expect(selection.targetFiles).toEqual([]);
  });

  test("keeps shared Playwright runtime utilities on the full suite", () => {
    const selection = selectChangedPlaywrightTargets(
      "apps/web/utils/playwright/browser-diagnostics.ts",
      appRoot,
    );

    expect(selection.runFullSuite).toBe(true);
    expect(selection.targetFiles).toEqual([]);
  });

  test("does not try to run a deleted spec", () => {
    const selection = selectChangedPlaywrightTargets(
      "apps/web/__tests__/playwright/emulated/mail/deleted.spec.ts",
      appRoot,
    );

    expect(selection).toMatchObject({
      runFullSuite: false,
      targetFiles: [],
    });
  });

  test("selects all areas when a common app dependency changes", () => {
    const selection = selectChangedPlaywrightTargets(
      "apps/web/components/SideNavWithTopNav.tsx",
      appRoot,
    );

    expect(selection.runFullSuite).toBe(false);
    expect(selection.targetFiles).toHaveLength(fullSuites.length);
  });

  test("skips colocated unit tests and uncovered product files", () => {
    const selection = selectChangedPlaywrightTargets(
      [
        "apps/web/utils/mail-engine/reply-drafts.test.ts",
        "apps/web/hooks/useCalendarUpcomingEvents.tsx",
      ].join("\n"),
      appRoot,
    );

    expect(selection).toMatchObject({
      runFullSuite: false,
      targetFiles: [],
    });
  });

  test("uses the full suite outside pull requests", () => {
    const selection = selectChangedPlaywrightTargets("", appRoot);

    expect(selection.runFullSuite).toBe(true);
  });
});

function withFeatureFixture(run) {
  const root = mkdtempSync(path.join(tmpdir(), "playwright-coverage-"));
  const mail = "app/(app)/[emailAccountId]/mail";
  const specs = "__tests__/playwright/emulated/mail";
  const write = (file, source) => {
    const absolutePath = path.join(root, file);
    mkdirSync(path.dirname(absolutePath), { recursive: true });
    writeFileSync(absolutePath, source);
  };
  try {
    write(`${mail}/page.tsx`, 'import "./MailShell";');
    write(`${mail}/MailShell.tsx`, 'import "./First"; import "./Second";');
    write(`${mail}/First.tsx`, 'import "@/hooks/useFeature";');
    write(`${mail}/Second.tsx`, 'import "@/hooks/useFeature";');
    write(`${mail}/Unrelated.tsx`, "");
    write(`${mail}/unknown.tsx`, "");
    write("hooks/useFeature.ts", "");
    for (const name of ["first", "second", "unrelated"]) {
      write(`${specs}/${name}.spec.ts`, "");
    }
    write(
      `${specs}/coverage.json`,
      JSON.stringify({
        "first.spec.ts": [`${mail}/First.tsx`],
        "second.spec.ts": [`${mail}/Second.tsx`],
        "unrelated.spec.ts": [`${mail}/Unrelated.tsx`],
      }),
    );
    run(root, write);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
