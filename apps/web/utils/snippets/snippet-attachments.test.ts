import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import {
  addSnippetAttachment,
  checkSnippetAttachmentLimits,
  decodeBase64Attachment,
  getSnippetAttachmentContent,
  removeSnippetAttachment,
} from "./snippet-attachments";
import { SNIPPET_ATTACHMENT_LIMITS } from "./snippet-attachment-limits";

vi.mock("@/utils/prisma");

const owner = { emailAccountId: "acc-1", snippetId: "snip-1" };

beforeEach(() => {
  prisma.$transaction.mockImplementation((async (
    run: (tx: typeof prisma) => Promise<unknown>,
  ) => run(prisma)) as never);
  prisma.$queryRaw.mockResolvedValue([{ id: "snip-1" }] as never);
  prisma.snippetAttachment.findMany.mockResolvedValue([]);
  prisma.snippetAttachment.create.mockImplementation((async ({
    data,
  }: {
    data: { filename: string; mimeType: string; size: number };
  }) => ({
    id: "att-1",
    filename: data.filename,
    mimeType: data.mimeType,
    size: data.size,
  })) as never);
});

describe("addSnippetAttachment", () => {
  it("stores the file on a snippet the account owns", async () => {
    const result = await addSnippetAttachment({
      ...owner,
      filename: "brochure.pdf",
      mimeType: "application/pdf",
      content: new Uint8Array([1, 2, 3]),
    });

    // The snippet row is locked for the account before the limits are read.
    const [sql, ...values] = prisma.$queryRaw.mock.calls[0] as unknown as [
      TemplateStringsArray,
      ...unknown[],
    ];
    expect(sql.join("?")).toContain("FOR UPDATE");
    expect(values).toEqual(["snip-1", "acc-1"]);
    expect(prisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.snippetAttachment.findMany.mock.invocationCallOrder[0],
    );
    expect(prisma.$transaction).toHaveBeenCalledOnce();
    expect(result).toEqual({
      id: "att-1",
      filename: "brochure.pdf",
      mimeType: "application/pdf",
      size: 3,
    });
  });

  it("refuses another account's snippet", async () => {
    prisma.$queryRaw.mockResolvedValue([] as never);
    await expect(
      addSnippetAttachment({
        ...owner,
        filename: "a.txt",
        mimeType: "text/plain",
        content: new Uint8Array([1]),
      }),
    ).rejects.toThrow("Snippet not found");
    expect(prisma.snippetAttachment.create).not.toHaveBeenCalled();
  });

  it("falls back to a generic type for an odd MIME type", async () => {
    await addSnippetAttachment({
      ...owner,
      filename: "notes",
      mimeType: "not a type",
      content: new Uint8Array([1]),
    });
    expect(prisma.snippetAttachment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ mimeType: "application/octet-stream" }),
      }),
    );
  });

  it("rejects names that could break a mail header", async () => {
    await expect(
      addSnippetAttachment({
        ...owner,
        filename: "bad\r\nname.txt",
        mimeType: "text/plain",
        content: new Uint8Array([1]),
      }),
    ).rejects.toThrow("invalid");
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("enforces the per-file, file-count and total limits", async () => {
    await expect(
      addSnippetAttachment({
        ...owner,
        filename: "big.bin",
        mimeType: "application/octet-stream",
        content: new Uint8Array(SNIPPET_ATTACHMENT_LIMITS.maxFileBytes + 1),
      }),
    ).rejects.toThrow("at most");

    prisma.snippetAttachment.findMany.mockResolvedValue(
      Array.from({ length: SNIPPET_ATTACHMENT_LIMITS.maxFiles }, () => ({
        size: 1,
      })) as never,
    );
    await expect(
      addSnippetAttachment({
        ...owner,
        filename: "one-more.txt",
        mimeType: "text/plain",
        content: new Uint8Array([1]),
      }),
    ).rejects.toThrow("files at most");

    prisma.snippetAttachment.findMany.mockResolvedValue([
      { size: SNIPPET_ATTACHMENT_LIMITS.maxTotalBytes - 10 },
    ] as never);
    await expect(
      addSnippetAttachment({
        ...owner,
        filename: "over.txt",
        mimeType: "text/plain",
        content: new Uint8Array(20),
      }),
    ).rejects.toThrow("add up to");
  });

  it("caps all snippet files of one account together", async () => {
    prisma.snippetAttachment.aggregate.mockResolvedValueOnce({
      _sum: { size: SNIPPET_ATTACHMENT_LIMITS.maxAccountBytes - 10 },
    } as never);
    await expect(
      addSnippetAttachment({
        ...owner,
        filename: "over.txt",
        mimeType: "text/plain",
        content: new Uint8Array(20),
      }),
    ).rejects.toThrow("per account");
    expect(prisma.snippetAttachment.aggregate).toHaveBeenCalledWith({
      where: { snippet: { emailAccountId: "acc-1" } },
      _sum: { size: true },
    });
    // Taken under a per-account lock, so two uploads can't both pass.
    const lockSql = (
      prisma.$queryRaw.mock.calls[1] as unknown as [TemplateStringsArray]
    )[0].join("?");
    expect(lockSql).toContain("pg_advisory_xact_lock");
    expect(prisma.snippetAttachment.create).not.toHaveBeenCalled();
  });

  it("rejects an empty file", async () => {
    await expect(
      addSnippetAttachment({
        ...owner,
        filename: "empty.txt",
        mimeType: "text/plain",
        content: new Uint8Array(),
      }),
    ).rejects.toThrow("empty");
  });
});

describe("removeSnippetAttachment and getSnippetAttachmentContent", () => {
  it("only touch files on the account's own snippets", async () => {
    prisma.snippetAttachment.deleteMany.mockResolvedValue({ count: 1 });
    await removeSnippetAttachment({ ...owner, attachmentId: "att-1" });
    expect(prisma.snippetAttachment.deleteMany).toHaveBeenCalledWith({
      where: {
        id: "att-1",
        snippetId: "snip-1",
        snippet: { emailAccountId: "acc-1" },
      },
    });

    prisma.snippetAttachment.deleteMany.mockResolvedValue({ count: 0 });
    await expect(
      removeSnippetAttachment({ ...owner, attachmentId: "att-2" }),
    ).rejects.toThrow("not found");

    prisma.snippetAttachment.findFirst.mockResolvedValue(null);
    await expect(
      getSnippetAttachmentContent({ ...owner, attachmentId: "att-2" }),
    ).rejects.toThrow("not found");
  });
});

describe("decodeBase64Attachment", () => {
  it("decodes base64 and rejects anything else", () => {
    expect(Array.from(decodeBase64Attachment("AQID"))).toEqual([1, 2, 3]);
    expect(Array.from(decodeBase64Attachment("AQ\nID"))).toEqual([1, 2, 3]);
    expect(() => decodeBase64Attachment("not base64!")).toThrow("base64");
  });
});

describe("checkSnippetAttachmentLimits", () => {
  it("counts the files kept and the files added together", () => {
    expect(() =>
      checkSnippetAttachmentLimits({
        kept: [{ size: 1 }],
        added: [{ content: new Uint8Array(1) }],
      }),
    ).not.toThrow();
    expect(() =>
      checkSnippetAttachmentLimits({
        kept: Array.from(
          { length: SNIPPET_ATTACHMENT_LIMITS.maxFiles },
          () => ({
            size: 1,
          }),
        ),
        added: [{ content: new Uint8Array(1) }],
      }),
    ).toThrow("files at most");
    expect(() =>
      checkSnippetAttachmentLimits({
        kept: [{ size: SNIPPET_ATTACHMENT_LIMITS.maxTotalBytes }],
        added: [{ content: new Uint8Array(1) }],
      }),
    ).toThrow("add up to");
  });
});
