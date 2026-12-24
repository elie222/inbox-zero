import { describe, expect, it, vi } from "vitest";
import { endsWithPendingBulkInboxAction } from "./chat-bulk-inbox-tool";
import { hideToolErrorFromUser } from "./tool-error-visibility";

vi.mock("server-only", () => ({}));

describe("endsWithPendingBulkInboxAction", () => {
  it("ends the turn when a bulk action card is the only pending reply", () => {
    expect(
      endsWithPendingBulkInboxAction([
        {
          toolResults: [
            {
              toolName: "bulkManageInbox",
              output: {
                requiresConfirmation: true,
                confirmationState: "pending",
              },
            },
          ],
        },
      ]),
    ).toBe(true);
  });

  it("lets the model reply when the bulk search found nothing to do", () => {
    expect(
      endsWithPendingBulkInboxAction([
        {
          toolResults: [
            {
              toolName: "bulkManageInbox",
              output: { success: true, estimatedThreadCount: 0 },
            },
            { toolName: "searchInbox", output: { requiresConfirmation: true } },
          ],
        },
      ]),
    ).toBe(false);
  });

  it("lets the model reply when a sibling tool ran in the same step", () => {
    expect(
      endsWithPendingBulkInboxAction([
        {
          toolResults: [
            {
              toolName: "manageInbox",
              output: {
                success: false,
                action: "unsubscribe_senders",
                failedSenders: ["news@example.com"],
              },
            },
            {
              toolName: "bulkManageInbox",
              output: {
                requiresConfirmation: true,
                confirmationState: "pending",
              },
            },
          ],
        },
      ]),
    ).toBe(false);
  });

  it("lets the model reply when an earlier step had a user-visible tool failure", () => {
    expect(
      endsWithPendingBulkInboxAction([
        {
          toolResults: [
            {
              toolName: "manageInbox",
              output: {
                success: false,
                action: "unsubscribe_senders",
                failedSenders: ["news@example.com"],
              },
            },
          ],
        },
        {
          toolResults: [
            {
              toolName: "bulkManageInbox",
              output: {
                requiresConfirmation: true,
                confirmationState: "pending",
              },
            },
          ],
        },
      ]),
    ).toBe(false);
  });

  it("still ends the turn when an earlier step only had an internal hidden error", () => {
    expect(
      endsWithPendingBulkInboxAction([
        {
          toolResults: [
            {
              toolName: "manageInbox",
              output: hideToolErrorFromUser({
                error: 'Label "Receipts" does not exist.',
              }),
            },
          ],
        },
        {
          toolResults: [
            {
              toolName: "bulkManageInbox",
              output: {
                requiresConfirmation: true,
                confirmationState: "pending",
              },
            },
          ],
        },
      ]),
    ).toBe(true);
  });
});
