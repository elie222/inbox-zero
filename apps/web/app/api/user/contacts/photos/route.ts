import { NextResponse } from "next/server";
import { env } from "@/env";
import { createEmailProvider } from "@/utils/email/provider";
import { isInvalidGrantError, SafeError } from "@/utils/error";
import type { Logger } from "@/utils/logger";
import { withEmailAccount } from "@/utils/middleware";
import prisma from "@/utils/prisma";
import {
  getCachedContactPhotos,
  setCachedContactPhotos,
  setFailedContactPhotoSweep,
} from "@/utils/redis/contact-photos";

export type ContactPhotosResponse = Awaited<ReturnType<typeof getData>>;

export const GET = withEmailAccount("user/contacts/photos", async (request) => {
  if (!env.NEXT_PUBLIC_CONTACTS_ENABLED) {
    return NextResponse.json(
      { error: "Contacts API not enabled" },
      { status: 404 },
    );
  }

  const result = await getData({
    userId: request.auth.userId,
    emailAccountId: request.auth.emailAccountId,
    logger: request.logger,
  });

  return NextResponse.json(result);
});

async function getData({
  userId,
  emailAccountId,
  logger,
}: {
  userId: string;
  emailAccountId: string;
  logger: Logger;
}) {
  const cached = await getCachedContactPhotos(emailAccountId, logger);
  if (cached) return { photos: cached };

  const emailAccount = await prisma.emailAccount.findUnique({
    where: { id: emailAccountId, userId },
    select: {
      id: true,
      account: {
        select: {
          provider: true,
          access_token: true,
          refresh_token: true,
          expires_at: true,
          scope: true,
        },
      },
    },
  });
  if (!emailAccount) return { photos: {} };

  let emailProvider: Awaited<ReturnType<typeof createEmailProvider>>;
  try {
    emailProvider = await createEmailProvider({
      emailAccountId: emailAccount.id,
      provider: emailAccount.account.provider,
      logger,
      tokens: {
        accessToken: emailAccount.account.access_token,
        refreshToken: emailAccount.account.refresh_token,
        expiresAt: emailAccount.account.expires_at?.getTime() ?? null,
        scope: emailAccount.account.scope,
      },
    });
  } catch (error) {
    if (isInvalidGrantError(error)) {
      throw new SafeError("No refresh token");
    }
    throw error;
  }

  try {
    const photos = await emailProvider.getContactPhotos();
    await setCachedContactPhotos(emailAccountId, photos, logger);
    return { photos };
  } catch (error) {
    // Avatars fall back to initials.
    logger.warn("Failed to load contact photos", { error });
    await setFailedContactPhotoSweep(emailAccountId, logger);
    return { photos: {} };
  }
}
