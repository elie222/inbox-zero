/** @vitest-environment jsdom */

import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { InboxBundleRow } from "./InboxBundleRow";
import type { ListThread } from "./types";
import type { EmailLabels } from "@/providers/email-label-types";

(globalThis as { React?: typeof React }).React = React;

afterEach(cleanup);

describe("InboxBundleRow", () => {
  it("shows each label from the bundled threads once, matched per account", () => {
    // Provider ids repeat across accounts, so `Label_1` names a different label in each.
    const labelsByAccount: Record<string, EmailLabels> = {
      work: {
        Label_1: { id: "Label_1", name: "Receipts" },
      },
      personal: {
        Label_1: { id: "Label_1", name: "Travel" },
        Label_2: { id: "Label_2", name: "receipts" },
      },
    };

    render(
      <InboxBundleRow
        bundle={{
          id: "sender:ada@example.com",
          kind: "sender",
          name: "Ada",
          expanded: false,
          threads: [
            thread("work", "t1", ["Label_1"]),
            thread("personal", "t2", ["Label_1", "Label_2"]),
          ],
        }}
        compact={false}
        expandedPreview={false}
        hasAnySelection={false}
        index={0}
        isFocused={false}
        isSelected={false}
        labelsByAccount={labelsByAccount}
        layout="list"
        onOpen={() => {}}
        onSelectRangeTo={() => {}}
        onToggleSelect={() => {}}
        selectionEnabled={false}
        userEmail="me@example.com"
        userLabels={{}}
      />,
    );

    expect(screen.getAllByText(/^receipts$/i)).toHaveLength(1);
    expect(screen.getByText("Travel")).toBeTruthy();
  });
});

function thread(accountId: string, id: string, labelIds: string[]): ListThread {
  const date = "2026-10-12T10:00:00.000Z";
  return {
    id,
    account: {
      id: accountId,
      email: `${accountId}@example.com`,
      name: null,
      image: null,
    },
    messageIds: [`${id}-m`],
    snippet: "Snippet",
    plan: undefined,
    plans: [],
    participantMessages: undefined,
    messages: [
      {
        id: `${id}-m`,
        threadId: id,
        snippet: "Snippet",
        subject: "Subject",
        date,
        internalDate: String(Date.parse(date)),
        labelIds: ["INBOX", ...labelIds],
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
