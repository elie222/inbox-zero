// Each label names what the scope covers among the tools still registered
// when the mailbox tools are off (utils/mcp/tools), so turning them off never
// hides a grant from the consent screen.
export function permissionLabel(scope: string, mailboxTools: boolean) {
  switch (scope) {
    case "mcp:read":
      return mailboxTools
        ? "Read and search mail, calendar events, assistant chats, composer snippets and signatures, and assistant settings such as knowledge, splits, categories, cold email senders, follow-ups and booking links (required)"
        : "View rules, statistics, and assistant settings such as knowledge, splits, categories, cold email senders, follow-ups and booking links (required)";
    case "mcp:write":
      return mailboxTools
        ? "Create drafts, organize mail, manage rules, composer snippets and signatures, and assistant settings (knowledge, splits, categories, digest, follow-ups, calendars, availability), and publish booking pages where others can book time on your calendar"
        : "Manage rules, including rules that act on your mail, and assistant settings (knowledge, splits, categories, digest, follow-ups, calendars, availability), and publish booking pages where others can book time on your calendar";
    case "mcp:send":
      return "Send and schedule email, answer calendar invitations (which notifies the organizer), and run rules that reply, forward or send";
    case "offline_access":
      return "Stay connected when you are away";
    default:
      return scope;
  }
}
