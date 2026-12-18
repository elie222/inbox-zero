import { setupI18n } from "@lingui/core";
import { describe, expect, it, vi } from "vitest";
import {
  buildBlockCommands,
  buildBlockedSendersPalette,
  buildSpamFollowUpPalette,
  buildUnsubscribeFollowUpPalette,
  getBlockCandidates,
  getBlockOptions,
  getFollowUpHeading,
  getQueuedBlockCandidates,
  hasBlockOptions,
  senderThreadsToTargets,
} from "./sender-follow-up";

const i18n = setupI18n({ locale: "en", messages: { en: {} } });

function target(accountId: string, ...froms: string[]) {
  return {
    selection: { emailAccountId: accountId },
    messages: froms.map((from) => ({ headers: { from } })),
  };
}

describe("getBlockCandidates", () => {
  const ownEmail = () => "me@company.example";

  it("takes the newest sender that isn't the account itself", () => {
    expect(
      getBlockCandidates(
        [
          target("acc", "News <News@shop.example>", "Me <me@company.example>"),
          target("acc", "news@shop.example"),
          target("acc", "Other <other@mail.example>"),
        ],
        ownEmail,
      ),
    ).toEqual({
      emailAccountId: "acc",
      ownEmail: "me@company.example",
      senders: ["news@shop.example", "other@mail.example"],
    });
  });

  it("gives nothing for targets in different accounts or without a sender", () => {
    expect(
      getBlockCandidates(
        [target("a", "x@shop.example"), target("b", "y@shop.example")],
        ownEmail,
      ),
    ).toBeNull();
    expect(
      getBlockCandidates([target("acc", "me@company.example")], ownEmail),
    ).toBeNull();
    expect(getBlockCandidates([], ownEmail)).toBeNull();
  });
});

describe("getQueuedBlockCandidates", () => {
  const ownEmail = () => "me@company.example";
  const targets = [
    { key: "t1", ...target("acc", "a@shop.example") },
    { key: "t2", ...target("acc", "b@mail.example") },
  ];

  it("gives nothing when the action queued nothing", () => {
    expect(getQueuedBlockCandidates(targets, [], ownEmail)).toBeNull();
    expect(getQueuedBlockCandidates(targets, undefined, ownEmail)).toBeNull();
  });

  it("offers only the senders of the conversations that queued", () => {
    expect(getQueuedBlockCandidates(targets, ["t2"], ownEmail)).toEqual({
      emailAccountId: "acc",
      ownEmail: "me@company.example",
      senders: ["b@mail.example"],
    });
  });
});

describe("getBlockOptions", () => {
  it("offers addresses and domains, setting shared domains aside", () => {
    expect(
      getBlockOptions({
        senders: ["a@shop.example", "b@shop.example", "friend@gmail.com"],
      }),
    ).toEqual({
      addresses: ["a@shop.example", "b@shop.example", "friend@gmail.com"],
      domains: ["shop.example"],
      sharedDomains: ["gmail.com"],
    });
  });

  it("leaves out what is already blocked, and addresses under a blocked domain", () => {
    const options = getBlockOptions(
      { senders: ["a@shop.example", "b@other.example"] },
      [
        { kind: "domain", value: "shop.example" },
        { kind: "address", value: "b@other.example" },
      ],
    );
    expect(options).toEqual({
      addresses: [],
      domains: ["other.example"],
      sharedDomains: [],
    });
    expect(hasBlockOptions(options)).toBe(true);
  });

  it("does not offer an Outlook domain block that would catch gmail.com", () => {
    const candidates = { senders: ["spammer@gmail.co"] };
    expect(getBlockOptions(candidates, [], true)).toEqual({
      addresses: ["spammer@gmail.co"],
      domains: [],
      sharedDomains: ["gmail.co"],
    });
    expect(getBlockOptions(candidates).domains).toEqual(["gmail.co"]);
  });

  it("never offers the account's own address or domain", () => {
    const options = getBlockOptions({
      senders: ["colleague@company.example"],
      ownEmail: "me@company.example",
    });
    expect(options.domains).toEqual([]);
    expect(options.addresses).toEqual(["colleague@company.example"]);
    expect(
      hasBlockOptions({ addresses: [], domains: [], sharedDomains: ["x"] }),
    ).toBe(false);
  });
});

describe("buildBlockCommands", () => {
  it("offers Block sender and Block domain with what each covers", () => {
    const onBlock = vi.fn();
    const commands = buildBlockCommands({
      i18n,
      options: {
        addresses: ["a@shop.example"],
        domains: ["shop.example"],
        sharedDomains: [],
      },
      onBlock,
    });
    expect(
      commands.map(({ id, label, description }) => ({
        id,
        label,
        description,
      })),
    ).toEqual([
      {
        id: "mail-block-sender",
        label: "Block sender",
        description: "a@shop.example",
      },
      {
        id: "mail-block-domain",
        label: "Block domain",
        description: "shop.example",
      },
    ]);
    commands[1].action();
    expect(onBlock).toHaveBeenCalledWith("domain", ["shop.example"]);
  });

  it("says an Outlook domain block also catches longer domains", () => {
    const commands = buildBlockCommands({
      i18n,
      options: {
        addresses: [],
        domains: ["shop.example"],
        sharedDomains: [],
      },
      onBlock: vi.fn(),
      domainMatchesLongerDomains: true,
    });
    expect(commands[0]?.description).toBe(
      "shop.example, and longer domains that start with it (Outlook matches by text)",
    );
  });

  it("shows Block domain disabled for a shared mail domain", () => {
    const commands = buildBlockCommands({
      i18n,
      options: {
        addresses: ["friend@gmail.com"],
        domains: [],
        sharedDomains: ["gmail.com"],
      },
      onBlock: vi.fn(),
    });
    expect(commands[1]).toMatchObject({
      id: "mail-block-domain",
      disabled: true,
      description: "gmail.com is shared by many senders",
    });
  });

  it("counts several senders", () => {
    const commands = buildBlockCommands({
      i18n,
      options: {
        addresses: ["a@x.example", "b@y.example", "c@z.example"],
        domains: ["x.example", "y.example"],
        sharedDomains: [],
      },
      onBlock: vi.fn(),
    });
    expect(commands.map((command) => command.label)).toEqual([
      "Block 3 senders",
      "Block 2 domains",
    ]);
    expect(commands[0].description).toBe("a@x.example, b@y.example +1");
  });
});

describe("buildSpamFollowUpPalette", () => {
  it("puts Block address first so ! then Enter blocks it, and ends with Don't block", () => {
    const onBlock = vi.fn();
    const commands = buildSpamFollowUpPalette({
      i18n,
      options: {
        addresses: ["a@shop.example"],
        domains: ["shop.example"],
        sharedDomains: [],
      },
      onBlock,
      onDismiss: vi.fn(),
    });
    expect(commands.map((command) => command.label)).toEqual([
      "Block address",
      "Block domain",
      "Don't block",
    ]);
    commands[0].action();
    expect(onBlock).toHaveBeenCalledWith("address", ["a@shop.example"]);
  });
});

describe("buildUnsubscribeFollowUpPalette", () => {
  it("offers Mark done all, Trash all, and keep", () => {
    const onMarkDoneAll = vi.fn();
    const onTrashAll = vi.fn();
    const commands = buildUnsubscribeFollowUpPalette({
      i18n,
      followUp: {
        kind: "unsubscribe",
        id: "f",
        emailAccountId: "acc",
        sender: "news@shop.example",
        senderName: "Shop",
        outcome: "unsubscribed",
      },
      onMarkDoneAll,
      onTrashAll,
      onKeep: vi.fn(),
    });
    expect(commands.map((command) => command.label)).toEqual([
      "Mark done all",
      "Trash all",
      "Keep conversations",
    ]);
    commands[0].action();
    commands[1].action();
    expect(onMarkDoneAll).toHaveBeenCalledTimes(1);
    expect(onTrashAll).toHaveBeenCalledTimes(1);
  });
});

describe("getFollowUpHeading", () => {
  it("says what happened before asking", () => {
    expect(
      getFollowUpHeading(i18n, {
        kind: "spam",
        id: "f",
        emailAccountId: "acc",
        senders: ["a@shop.example"],
      }),
    ).toBe("Marked spam. Block the sender?");
    const unsubscribe = {
      kind: "unsubscribe" as const,
      id: "f",
      emailAccountId: "acc",
      sender: "news@shop.example",
      senderName: "Shop",
    };
    expect(
      getFollowUpHeading(i18n, { ...unsubscribe, outcome: "unsubscribed" }),
    ).toBe("Unsubscribed from Shop. What about their conversations?");
    expect(
      getFollowUpHeading(i18n, { ...unsubscribe, outcome: "blocked" }),
    ).toBe("Blocked Shop. What about their conversations?");
  });
});

describe("buildBlockedSendersPalette", () => {
  it("lists each block with Unblock and keeps the palette open", () => {
    const onUnblock = vi.fn();
    const block = { id: "b1", kind: "domain" as const, value: "shop.example" };
    const [command] = buildBlockedSendersPalette({
      i18n,
      blockedSenders: [block],
      onUnblock,
    });
    expect(command).toMatchObject({
      label: "Unblock shop.example",
      description: "Domain",
      closeOnSelect: false,
    });
    command.action();
    expect(onUnblock).toHaveBeenCalledWith(block);
  });
});

describe("senderThreadsToTargets", () => {
  const threads = [
    {
      id: "t1",
      messages: [
        { id: "m1", labelIds: ["INBOX", "UNREAD"] },
        { id: "m2", labelIds: ["INBOX"] },
      ],
    },
    { id: "empty", messages: [] },
  ];

  it("keys targets like the single-account list", () => {
    expect(
      senderThreadsToTargets(threads, "acc", { combinedList: false }),
    ).toEqual([
      {
        emailAccountId: "acc",
        key: "t1",
        labelIds: ["INBOX", "UNREAD"],
        messageIds: ["m1", "m2"],
        threadId: "t1",
      },
    ]);
  });

  it("keys targets like the combined list", () => {
    expect(
      senderThreadsToTargets(threads, "acc", { combinedList: true })[0].key,
    ).toBe("acc:t1");
  });
});
