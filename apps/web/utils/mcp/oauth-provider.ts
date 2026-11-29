import { oauthProvider } from "@better-auth/oauth-provider";
import { APIError } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { jwt } from "better-auth/plugins";
import prisma from "@/utils/prisma";
import {
  getMcpResourceUrl,
  getMcpScopes,
  isMcpServerAvailable,
} from "@/utils/mcp/config";
import { applyNativeMcpClientRegistration } from "@/utils/mcp/oauth-registration";

export function mcpOAuthPlugins() {
  if (!isMcpServerAvailable()) return [];
  const scopes = getMcpScopes();

  return [
    jwt({ disableSettingJwtHeader: true }),
    mcpNativeClientInteropPlugin(),
    oauthProvider({
      loginPage: "/mcp/login",
      consentPage: "/mcp/consent",
      scopes,
      resources: [
        {
          identifier: getMcpResourceUrl(),
          name: "Inbox Zero MCP",
          allowedScopes: scopes,
        },
      ],
      clientRegistrationDefaultResources: [getMcpResourceUrl()],
      clientRegistrationAllowedResources: [getMcpResourceUrl()],
      grantTypes: ["authorization_code", "refresh_token"],
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      clientRegistrationDefaultScopes: ["mcp:read", "offline_access"],
      clientRegistrationAllowedScopes: scopes,
      customAccessTokenClaims: async ({ user, resources }) => {
        if (
          !user ||
          resources?.length !== 1 ||
          resources[0] !== getMcpResourceUrl()
        ) {
          throw new APIError("BAD_REQUEST", { error: "invalid_target" });
        }
        const access = await prisma.user.findUnique({
          where: { id: user.id },
          select: { mcpServerEnabled: true, mcpTokenVersion: true },
        });
        if (!access?.mcpServerEnabled) {
          throw new APIError("FORBIDDEN", { error: "access_denied" });
        }
        return { mcp_token_version: access.mcpTokenVersion };
      },
    }),
  ];
}

function mcpNativeClientInteropPlugin() {
  return {
    id: "mcp-native-client-interop",
    hooks: {
      before: [
        {
          matcher: (ctx: { path?: string }) => ctx.path === "/oauth2/register",
          handler: createAuthMiddleware(async (ctx) => {
            applyNativeMcpClientRegistration(ctx.body);
          }),
        },
      ],
    },
  };
}
