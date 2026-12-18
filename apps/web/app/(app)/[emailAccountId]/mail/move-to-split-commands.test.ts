import { setupI18n } from "@lingui/core";
import { describe, expect, it, vi } from "vitest";
import {
  buildMoveToSplitCommands,
  isImportantSplit,
  resolveMoveSender,
} from "./move-to-split-commands";

const i18n = setupI18n({ locale: "en", messages: { en: {} } });

describe("buildMoveToSplitCommands", () => {
  it("offers conversation, sender and domain moves for one conversation", () => {
    const moveToSplit = vi.fn();
    const commands = buildMoveToSplitCommands({
      moveToSplit,
      sender: { address: "alex@vendor.example", domain: "vendor.example" },
      targetCount: 1,
      i18n,
    });

    expect(commands.map((command) => command.label)).toEqual([
      "Move to Important",
      "Move all from alex@vendor.example to Important",
      "Move all from @vendor.example to Important",
      "Move to Other",
      "Move all from alex@vendor.example to Other",
      "Move all from @vendor.example to Other",
    ]);

    commands[2].action();
    expect(moveToSplit).toHaveBeenLastCalledWith("important", "domain");
    commands[3].action();
    expect(moveToSplit).toHaveBeenLastCalledWith("other", "thread");
  });

  it("moves only the conversations when several are selected", () => {
    const commands = buildMoveToSplitCommands({
      moveToSplit: vi.fn(),
      sender: { address: "alex@vendor.example", domain: "vendor.example" },
      targetCount: 3,
      i18n,
    });

    expect(commands.map((command) => command.label)).toEqual([
      "Move 3 conversations to Important",
      "Move 3 conversations to Other",
    ]);
  });

  it("leaves out the domain move when there is no domain to offer", () => {
    const commands = buildMoveToSplitCommands({
      moveToSplit: vi.fn(),
      sender: { address: "alex@vendor.example" },
      targetCount: 1,
      i18n,
    });

    expect(commands.map((command) => command.id)).toEqual([
      "mail-move-to-important",
      "mail-move-sender-to-important",
      "mail-move-to-other",
      "mail-move-sender-to-other",
    ]);
  });
});

describe("resolveMoveSender", () => {
  it("takes the latest sender who isn't the mailbox owner", () => {
    expect(
      resolveMoveSender(
        [
          { headers: { from: "Alex <Alex@Vendor.example>" } },
          { headers: { from: "Owner <owner@example.com>" } },
        ],
        "owner@example.com",
      ),
    ).toEqual({ address: "alex@vendor.example", domain: "vendor.example" });
  });

  it("offers no domain move for a shared mail domain or the owner's own", () => {
    expect(
      resolveMoveSender(
        [{ headers: { from: "Friend <friend@gmail.com>" } }],
        "owner@example.com",
      ),
    ).toEqual({ address: "friend@gmail.com", domain: undefined });
    expect(
      resolveMoveSender(
        [{ headers: { from: "Colleague <colleague@example.com>" } }],
        "owner@example.com",
      ),
    ).toEqual({ address: "colleague@example.com", domain: undefined });
  });

  it("returns nothing for a conversation only the owner wrote", () => {
    expect(
      resolveMoveSender(
        [{ headers: { from: "owner@example.com" } }],
        "owner@example.com",
      ),
    ).toBeNull();
  });
});

describe("isImportantSplit", () => {
  it("recognises the split Gmail's importance marker defines", () => {
    expect(
      isImportantSplit({ filters: [{ kind: "LABEL", value: "IMPORTANT" }] }),
    ).toBe(true);
    expect(
      isImportantSplit({
        filters: [
          { kind: "LABEL", value: "IMPORTANT" },
          { kind: "UNREAD", value: null },
        ],
      }),
    ).toBe(false);
  });
});
