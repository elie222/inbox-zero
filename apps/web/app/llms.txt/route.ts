import { env } from "@/env";
import { getLlmsTxt } from "@/utils/agent-markdown/content";
import { BRAND_NAME, SUPPORT_EMAIL } from "@/utils/branding";
import { isMcpSendAvailable, isMcpServerAvailable } from "@/utils/mcp/config";

export function GET() {
  const body = getLlmsTxt(
    env.NEXT_PUBLIC_BASE_URL,
    {
      brandName: BRAND_NAME,
      supportEmail: SUPPORT_EMAIL,
    },
    {
      externalApiEnabled: env.NEXT_PUBLIC_EXTERNAL_API_ENABLED,
      mcpServer: isMcpServerAvailable()
        ? {
            mailboxTools: env.MCP_MAILBOX_TOOLS_ENABLED,
            send: isMcpSendAvailable(),
          }
        : null,
    },
  );

  return new Response(body, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600, must-revalidate",
    },
  });
}
