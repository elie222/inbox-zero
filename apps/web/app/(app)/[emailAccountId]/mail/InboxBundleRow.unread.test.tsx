/** @vitest-environment jsdom */

import React from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ListThread } from "./types";

const rowProps = vi.hoisted(() => ({
  current: undefined as
    | { strings?: { unreadConversation?: string }; isUnread?: boolean }
    | undefined,
}));

vi.mock("@inboxzero/mail-ui/MailThreadRow", () => ({
  MailThreadRow: (props: typeof rowProps.current) => {
    rowProps.current = props;
    return null;
  },
}));

import { InboxBundleRow } from "./InboxBundleRow";

(globalThis as { React?: typeof React }).React = React;

afterEach(cleanup);

describe("InboxBundleRow", () => {
  it("passes a translated unread label to the row", () => {
    render(
      <InboxBundleRow
        bundle={{
          id: "bundle-1",
          kind: "sender",
          name: "Ada",
          threads: [unreadThread()],
          expanded: false,
        }}
        compact={false}
        expandedPreview={false}
        hasAnySelection={false}
        index={0}
        isFocused={false}
        isSelected={false}
        labelsByAccount={{}}
        layout="list"
        onOpen={() => {}}
        onSelectRangeTo={() => {}}
        onToggleSelect={() => {}}
        selectionEnabled={false}
        userEmail="me@example.com"
        userLabels={{}}
      />,
    );

    expect(rowProps.current?.isUnread).toBe(true);
    expect(rowProps.current?.strings?.unreadConversation).toBe(
      "Unread conversation",
    );
  });
});

function unreadThread(): ListThread {
  const date = "2026-10-12T10:00:00.000Z";
  return {
    id: "thread-1",
    messageIds: ["message-1"],
    snippet: "Snippet",
    plan: undefined,
    plans: [],
    participantMessages: undefined,
    messages: [
      {
        id: "message-1",
        threadId: "thread-1",
        snippet: "Snippet",
        subject: "Subject",
        date,
        internalDate: String(Date.parse(date)),
        labelIds: ["INBOX", "UNREAD"],
        parentFolderId: undefined,
        hasAttachment: false,
        headers: {
          from: "Ada <ada@example.com>",
          to: "me@example.com",
          date,
          subject: "Subject",
        },
      },
    ],
  };
}
