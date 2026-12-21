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

  // Snippet and signature tools are mailbox tools: list_* needs mcp:read,
  // create/update/delete_* need mcp:write.
  it("names composer snippets and signatures under read and write when the mailbox tools are on", () => {
    expect(permissionLabel("mcp:read", true)).toContain(
      "snippets and signatures",
    );
    expect(permissionLabel("mcp:write", true)).toContain(
      "snippets and signatures",
    );
  });

  // respond_to_calendar_invitation and real run_rules_on_thread runs need
  // mcp:send next to send_email and schedule_email.
  it("names calendar invitation answers and rule runs under send", () => {
    const send = permissionLabel("mcp:send", true);
    expect(send).toContain("email");
    expect(send).toContain("calendar invitations");
    expect(send).toContain("run rules");
  });
});
