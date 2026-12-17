import { describe, expect, it } from "vitest";
import { permissionLabel } from "@/app/(landing)/mcp/consent/permission-label";

describe("MCP consent permission labels", () => {
  // Follow-ups (list_follow_ups, get_follow_up_settings) and categories
  // (set_sender_category) stay registered when the mailbox tools are off.
  it.each([
    true,
    false,
  ])("names follow-ups under read and categories under write (mailbox tools %s)", (mailboxTools) => {
    const read = permissionLabel("mcp:read", mailboxTools);
    const write = permissionLabel("mcp:write", mailboxTools);
    expect(read).toContain("follow-ups");
    expect(read).toContain("categories");
    expect(write).toContain("categories");
    expect(write).toContain("follow-ups");
  });
});
