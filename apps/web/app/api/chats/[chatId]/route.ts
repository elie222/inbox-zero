import { NextResponse } from "next/server";
import { z } from "zod";
import prisma from "@/utils/prisma";
import { withEmailAccount } from "@/utils/middleware";
import { softDeleteChat } from "@/utils/chat/soft-delete";
import { CHAT_ACCOUNT_MISMATCH_ERROR_CODE } from "@/utils/config";

export type GetChatResponse = Awaited<ReturnType<typeof getChat>>;
const updateChatSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
});

export const GET = withEmailAccount(
  "chats/detail",
  async (request, { params }) => {
    const { emailAccountId, userId } = request.auth;
    const { chatId } = await params;

    if (!chatId) {
      return NextResponse.json(
        { error: "Chat ID is required." },
        { status: 400 },
      );
    }

    const chat = await getChat({ chatId, emailAccountId });

    // A new chat has no row until its first message, so a missing chat is
    // empty. Only the user's own accounts get the mismatch error, so other
    // users' chat ids look the same as unknown ones.
    if (
      !chat &&
      (await isChatInOtherAccountOfUser({ chatId, userId, emailAccountId }))
    ) {
      request.logger.warn("Chat belongs to another email account", { chatId });
      return NextResponse.json(
        {
          error: "This chat belongs to a different email account.",
          errorCode: CHAT_ACCOUNT_MISMATCH_ERROR_CODE,
          isKnownError: true,
        },
        { status: 403 },
      );
    }

    return NextResponse.json(chat);
  },
);

export const PATCH = withEmailAccount(
  "chats/update",
  async (request, { params }) => {
    const { emailAccountId } = request.auth;
    const { chatId } = await params;

    if (!chatId) {
      return NextResponse.json(
        { error: "Chat ID is required." },
        { status: 400 },
      );
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: "Invalid JSON body." },
        { status: 400 },
      );
    }

    const { data, error } = updateChatSchema.safeParse(body);
    if (error) {
      return NextResponse.json({ error: error.issues }, { status: 400 });
    }

    if (data.name === undefined) {
      return NextResponse.json(
        { error: "At least one field must be provided." },
        { status: 400 },
      );
    }

    const updatedChat = await updateChat({
      chatId,
      emailAccountId,
      name: data.name,
    });

    if (!updatedChat) {
      return NextResponse.json({ error: "Chat not found." }, { status: 404 });
    }

    return NextResponse.json(updatedChat);
  },
);

export const DELETE = withEmailAccount(
  "chats/delete",
  async (request, { params }) => {
    const { emailAccountId } = request.auth;
    const { chatId } = await params;

    if (!chatId) {
      return NextResponse.json(
        { error: "Chat ID is required." },
        { status: 400 },
      );
    }

    const deleted = await deleteChat({ chatId, emailAccountId });
    if (!deleted) {
      return NextResponse.json({ error: "Chat not found." }, { status: 404 });
    }

    return NextResponse.json({ success: true });
  },
);

async function getChat({
  chatId,
  emailAccountId,
}: {
  chatId: string;
  emailAccountId: string;
}) {
  const chat = await prisma.chat.findFirst({
    where: {
      id: chatId,
      emailAccountId,
      deletedAt: null,
    },
    include: {
      messages: {
        orderBy: {
          createdAt: "asc",
        },
      },
    },
  });

  return chat;
}

async function updateChat({
  chatId,
  emailAccountId,
  name,
}: {
  chatId: string;
  emailAccountId: string;
  name?: string;
}) {
  const result = await prisma.chat.updateMany({
    where: {
      id: chatId,
      emailAccountId,
      deletedAt: null,
    },
    data: {
      ...(name !== undefined ? { name } : {}),
    },
  });

  if (result.count === 0) return null;

  return prisma.chat.findFirst({
    where: {
      id: chatId,
      emailAccountId,
      deletedAt: null,
    },
    include: {
      messages: {
        orderBy: {
          createdAt: "asc",
        },
      },
    },
  });
}

async function deleteChat({
  chatId,
  emailAccountId,
}: {
  chatId: string;
  emailAccountId: string;
}) {
  return softDeleteChat({ chatId, emailAccountId });
}

async function isChatInOtherAccountOfUser({
  chatId,
  userId,
  emailAccountId,
}: {
  chatId: string;
  userId: string;
  emailAccountId: string;
}) {
  const chat = await prisma.chat.findFirst({
    where: { id: chatId, deletedAt: null, emailAccount: { userId } },
    select: { emailAccountId: true },
  });
  // The first send may have created this chat since the initial lookup.
  return chat !== null && chat.emailAccountId !== emailAccountId;
}
