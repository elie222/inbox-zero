import { headers } from "next/headers";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { connection } from "next/server";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { env } from "@/env";
import { auth, betterAuthConfig } from "@/utils/auth";
import { getMcpServerAccess } from "@/utils/mcp/access";
import { getMcpScopes, isMcpServerAvailable } from "@/utils/mcp/config";
import { buildLoginRedirectUrl, buildRedirectUrl } from "@/utils/redirect";
import { McpConsent } from "@/app/(landing)/mcp/consent/McpConsent";

export default async function McpConsentPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // The MCP flag can be enabled at runtime after a build with it disabled.
  await connection();
  if (!isMcpServerAvailable()) notFound();
  const params = await searchParams;
  const session = await auth();
  if (!session?.user)
    redirect(buildLoginRedirectUrl(buildRedirectUrl("/mcp/consent", params)));
  if (
    typeof params.client_id !== "string" ||
    typeof params.scope !== "string" ||
    typeof params.sig !== "string"
  )
    notFound();
  const scopes = params.scope.split(" ").filter(Boolean);
  const allowedScopes: string[] = getMcpScopes();
  if (scopes.some((scope) => !allowedScopes.includes(scope))) notFound();
  // Email code sessions are rejected by every authorization endpoint, so this
  // page cannot load the client or record a decision for them.
  if (session.session.emailOtp === true)
    return (
      <main className="mx-auto flex min-h-screen max-w-md items-center px-4 py-12">
        <Card className="w-full">
          <CardHeader>
            <CardTitle>Sign in with Google or Microsoft</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <p className="text-sm text-muted-foreground">
              Email code sign-in can't authorize apps.
            </p>
            <Link
              href="/settings"
              className="text-sm text-muted-foreground underline"
            >
              Settings
            </Link>
          </CardContent>
        </Card>
      </main>
    );
  const requestHeaders = await headers();
  const [client, access] = await Promise.all([
    betterAuthConfig.api.getOAuthClientPublic({
      headers: requestHeaders,
      query: { client_id: params.client_id },
    }),
    getMcpServerAccess(session.user.id),
  ]);
  return (
    <McpConsent
      clientName={client.client_name || "MCP application"}
      scopes={scopes}
      enabled={access.enabled}
      mailboxTools={env.MCP_MAILBOX_TOOLS_ENABLED}
      defaultSelectAllScopes={isOpenAiOAuthRedirectUri(params.redirect_uri)}
    />
  );
}

function isOpenAiOAuthRedirectUri(redirectUri: unknown): boolean {
  if (typeof redirectUri !== "string") return false;
  try {
    const url = new URL(redirectUri);
    if (url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase();
    return (
      host === "chatgpt.com" ||
      host.endsWith(".chatgpt.com") ||
      host === "openai.com" ||
      host.endsWith(".openai.com")
    );
  } catch {
    return false;
  }
}
