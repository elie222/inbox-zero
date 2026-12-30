import {
  Client,
  MiddlewareFactory,
  type Context,
  type Middleware,
} from "@microsoft/microsoft-graph-client";
import type { User } from "@microsoft/microsoft-graph-types";
import { saveTokens } from "@/utils/auth/save-tokens";
import { cleanupInvalidTokens } from "@/utils/auth/cleanup-invalid-tokens";
import { env } from "@/env";
import type { Logger } from "@/utils/logger";
import {
  getMicrosoftGraphClientOptions,
  getMicrosoftOauthAuthorizeUrl,
  requestMicrosoftToken,
} from "@/utils/outlook/oauth";
import { SCOPES } from "@/utils/outlook/scopes";
import { isInvalidGrantError, SafeError } from "@/utils/error";
import { invalidateCachedOutlookCategoryMap } from "@/utils/redis/outlook-metadata-cache";

// Add buffer time to prevent token expiry during long-running operations
const TOKEN_REFRESH_BUFFER_MS = 10 * 60 * 1000; // 10 minutes

// Wrapper class to hold both the Microsoft Graph client and its access token
export class OutlookClient {
  private readonly client: Client;
  private readonly accessToken: string;
  private readonly logger: Logger;
  private readonly emailAccountId?: string;
  private folderIdCache: Record<string, string> | null = null;
  private categoryMapCache: Map<string, string> | null = null;

  constructor(accessToken: string, logger: Logger, emailAccountId?: string) {
    this.accessToken = accessToken;
    this.logger = logger;
    this.emailAccountId = emailAccountId;
    const graphClientOptions = getMicrosoftGraphClientOptions(accessToken);
    const fetchOptions = {
      headers: {
        Prefer: 'IdType="ImmutableId"',
      },
    };

    if (graphClientOptions.baseUrl?.startsWith("http://")) {
      const authProvider = {
        getAccessToken: async () => this.accessToken,
      };
      const middleware =
        MiddlewareFactory.getDefaultMiddlewareChain(authProvider);
      middleware.splice(
        1,
        0,
        new OutlookEmulatorUrlMiddleware(graphClientOptions.baseUrl),
      );
      this.client = Client.initWithMiddleware({
        defaultVersion: graphClientOptions.defaultVersion,
        fetchOptions,
        middleware,
      });
      return;
    }

    this.client = Client.init({
      authProvider: (done) => {
        done(null, this.accessToken);
      },
      defaultVersion: "v1.0",
      ...graphClientOptions,
      fetchOptions,
    });
  }

  getClient(): Client {
    return this.client;
  }

  getAccessToken(): string {
    return this.accessToken;
  }

  getEmailAccountId(): string | undefined {
    return this.emailAccountId;
  }

  getFolderIdCache(): Record<string, string> | null {
    return this.folderIdCache;
  }

  setFolderIdCache(cache: Record<string, string>): void {
    // A partial lookup cannot distinguish Archive from a custom folder.
    if (!cache.inbox || !cache.archive) return;
    this.folderIdCache = cache;
  }

  getCategoryMapCache(): Map<string, string> | null {
    return this.categoryMapCache;
  }

  setCategoryMapCache(cache: Map<string, string>): void {
    this.categoryMapCache = cache;
  }

  invalidateCategoryMapCache(): void {
    this.categoryMapCache = null;
    if (this.emailAccountId) {
      invalidateCachedOutlookCategoryMap(
        this.emailAccountId,
        this.logger,
      ).catch(() => {});
    }
  }

  // Helper methods for common operations
  async getUserProfile(): Promise<User> {
    return await this.client
      .api("/me")
      .select("id,displayName,mail,userPrincipalName")
      .get();
  }

  async getUserPhoto(): Promise<string | null> {
    try {
      const photoResponse = await this.client.api("/me/photo/$value").get();

      if (photoResponse) {
        const arrayBuffer = await photoResponse.arrayBuffer();
        const base64 = Buffer.from(arrayBuffer).toString("base64");
        return `data:image/jpeg;base64,${base64}`;
      }
      return null;
    } catch {
      this.logger.warn("Error getting user photo");
      return null;
    }
  }
}

class OutlookEmulatorUrlMiddleware implements Middleware {
  private next?: Middleware;
  private readonly baseUrl: string;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  setNext(next: Middleware) {
    this.next = next;
  }

  async execute(context: Context) {
    const requestUrl =
      typeof context.request === "string"
        ? context.request
        : context.request.url;
    const rewrittenUrl = requestUrl.replace(
      "https://graph.microsoft.com",
      this.baseUrl,
    );
    context.request =
      typeof context.request === "string"
        ? rewrittenUrl
        : new Request(rewrittenUrl, context.request);

    if (!this.next)
      throw new Error("Outlook emulator middleware is incomplete");
    await this.next.execute(context);
  }
}

// Helper to create OutlookClient instance
export const createOutlookClient = (
  accessToken: string,
  logger: Logger,
  emailAccountId?: string,
) => {
  if (!accessToken) throw new SafeError("No access token provided");
  return new OutlookClient(accessToken, logger, emailAccountId);
};

// Similar to Gmail's getGmailClientWithRefresh
export const getOutlookClientWithRefresh = async ({
  accessToken,
  refreshToken,
  expiresAt,
  emailAccountId,
  logger,
}: {
  accessToken?: string | null;
  refreshToken: string | null;
  expiresAt: number | null;
  emailAccountId: string;
  logger: Logger;
}): Promise<OutlookClient> => {
  if (!refreshToken) {
    // expected for disconnected accounts
    logger.warn("No refresh token", { emailAccountId });
    await cleanupInvalidTokens({
      emailAccountId,
      reason: "invalid_grant",
      failedAccessToken: accessToken ?? undefined,
      failedRefreshToken: null,
      logger,
    }).catch((error) =>
      logger.warn("Failed to record missing refresh token", { error }),
    );
    throw new SafeError("No refresh token");
  }

  // Check if token needs refresh
  const expiryDate = expiresAt ? expiresAt : null;
  if (
    accessToken &&
    expiryDate &&
    expiryDate > Date.now() + TOKEN_REFRESH_BUFFER_MS
  ) {
    return createOutlookClient(accessToken, logger, emailAccountId);
  }

  // Refresh token
  try {
    if (!env.MICROSOFT_CLIENT_ID || !env.MICROSOFT_CLIENT_SECRET) {
      throw new Error("Microsoft login not enabled - missing credentials");
    }

    const response = await requestMicrosoftToken({
      client_id: env.MICROSOFT_CLIENT_ID,
      client_secret: env.MICROSOFT_CLIENT_SECRET,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    });

    const tokens = await response.json();

    if (!response.ok) {
      const errorMessage =
        tokens.error_description || "Failed to refresh token";

      // AADSTS7000215 = Invalid client secret
      // Happens when Azure AD client secret rotates or refresh token expires
      // Background processes (watch-manager) will catch and log this as a warning
      // User-facing flows will show an error prompting reconnection
      if (errorMessage.includes("AADSTS7000215")) {
        logger.warn(
          "Microsoft refresh token failed - user may need to reconnect",
          {
            emailAccountId,
          },
        );
      }

      // Microsoft identity platform errors that require user re-authentication:
      // AADSTS70000 = Scopes unauthorized or expired
      // AADSTS70008 = Refresh token expired due to inactivity
      // AADSTS70011 = Invalid scope
      // AADSTS700082 = Refresh token expired
      // AADSTS65001 = User hasn't consented to permissions
      // AADSTS500011 = Resource principal not found (scope issue)
      // AADSTS54005 = Authorization code already redeemed
      // AADSTS50076 = MFA required (Conditional Access policy)
      // AADSTS50079 = MFA registration required
      // AADSTS50158 = External security challenge not satisfied
      // AADSTS530003 = Device must be managed (Conditional Access policy)
      // AADSTS530032 = User blocked due to risk on home tenant
      // AADSTS9002313 = Malformed request, e.g. a corrupt refresh token
      // AADSTS135010 = The user's device-bound key is no longer configured
      // Invalid grants are handled by isInvalidGrantError.
      const requiresReauth =
        isInvalidGrantError(errorMessage) ||
        errorMessage.includes("AADSTS70000") ||
        errorMessage.includes("AADSTS70008") ||
        errorMessage.includes("AADSTS70011") ||
        errorMessage.includes("AADSTS700082") ||
        errorMessage.includes("AADSTS65001") ||
        errorMessage.includes("AADSTS500011") ||
        errorMessage.includes("AADSTS54005") ||
        errorMessage.includes("AADSTS50076") ||
        errorMessage.includes("AADSTS50079") ||
        errorMessage.includes("AADSTS50158") ||
        errorMessage.includes("AADSTS530003") ||
        errorMessage.includes("AADSTS530032") ||
        errorMessage.includes("AADSTS9002313") ||
        errorMessage.includes("AADSTS135010");

      if (requiresReauth) {
        logger.warn(
          "Microsoft authorization expired - user needs to reconnect",
          {
            emailAccountId,
            errorMessage,
          },
        );

        await cleanupInvalidTokens({
          emailAccountId,
          reason: "invalid_grant",
          failedAccessToken: accessToken ?? undefined,
          failedRefreshToken: refreshToken,
          logger,
        }).catch((cleanupError) =>
          logger.warn("Failed to clean up invalid Outlook tokens", {
            cleanupError,
          }),
        );

        throw new SafeError(
          "Your Microsoft authorization has expired. Please sign out and log in again to reconnect your account.",
        );
      }

      throw new Error(errorMessage);
    }

    // Save new tokens
    await saveTokens({
      tokens: {
        access_token: tokens.access_token,
        expires_at: Math.floor(Date.now() / 1000 + tokens.expires_in),
      },
      accountRefreshToken: refreshToken,
      emailAccountId,
      provider: "microsoft",
      expectedExpiresAt: expiresAt,
    });

    return createOutlookClient(tokens.access_token, logger, emailAccountId);
  } catch (error) {
    if (isInvalidGrantError(error)) {
      logger.warn("Error refreshing Outlook access token", { error });
    }

    throw error;
  }
};

export const getAccessTokenFromClient = (client: OutlookClient): string =>
  client.getAccessToken();

// Helper function to get the OAuth2 URL for linking accounts
export function getLinkingOAuth2Url({
  loginHint,
}: {
  loginHint?: string;
} = {}) {
  if (!env.MICROSOFT_CLIENT_ID) {
    throw new Error("Microsoft login not enabled - missing client ID");
  }

  const params = new URLSearchParams({
    client_id: env.MICROSOFT_CLIENT_ID,
    response_type: "code",
    redirect_uri: `${env.NEXT_PUBLIC_BASE_URL}/api/outlook/linking/callback`,
    scope: SCOPES.join(" "),
    // we can't use select_account because we need a new refresh token if the users is stale
    prompt: "consent",
  });

  // Reconnects target one mailbox, so point Microsoft at it rather than letting
  // whichever account the browser is already signed into decide.
  if (loginHint) params.set("login_hint", loginHint);

  return `${getMicrosoftOauthAuthorizeUrl()}?${params.toString()}`;
}

// Helper types for common Microsoft Graph operations
export type { Client as GraphClient };
