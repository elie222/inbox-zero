import { afterEach, describe, expect, it, vi } from "vitest";
import { findAttachmentSendBlocker } from "@/app/(app)/[emailAccountId]/compose/compose-attachments";
import {
  attachSnippetFiles,
  fetchSnippetAttachmentFile,
  removeSnippetAttachmentFile,
  uploadSnippetAttachment,
} from "./snippet-attachment-client";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("snippet attachment client", () => {
  it("uploads the raw file with its name and type", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        id: "att-1",
        filename: "a b.pdf",
        mimeType: "application/pdf",
        size: 3,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const file = new File(["abc"], "a b.pdf", { type: "application/pdf" });

    const result = await uploadSnippetAttachment({
      emailAccountId: "acc-1",
      snippetId: "snip 1",
      file,
    });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe(
      "/api/user/snippets/snip%201/attachments?filename=a+b.pdf&mimeType=application%2Fpdf",
    );
    expect(init.method).toBe("POST");
    expect(init.body).toBe(file);
    expect(result.id).toBe("att-1");
  });

  it("reads a stored file back as a File with its name and type", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([1, 2]))),
    );
    const file = await fetchSnippetAttachmentFile({
      emailAccountId: "acc-1",
      snippetId: "snip-1",
      attachment: {
        id: "att-1",
        filename: "notes.txt",
        mimeType: "text/plain",
        size: 2,
      },
    });
    expect(file.name).toBe("notes.txt");
    expect(file.type).toBe("text/plain");
    expect(file.size).toBe(2);
  });

  it("passes the server's error message on", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: "Snippet file not found" }), {
            status: 404,
          }),
      ),
    );
    await expect(
      removeSnippetAttachmentFile({
        emailAccountId: "acc-1",
        snippetId: "snip-1",
        attachmentId: "att-1",
      }),
    ).rejects.toThrow("Snippet file not found");
  });
});

describe("attachSnippetFiles", () => {
  const files = [
    { id: "att-1", filename: "a.txt", mimeType: "text/plain", size: 1 },
    { id: "att-2", filename: "b.txt", mimeType: "text/plain", size: 1 },
  ];

  it("holds a send back while the snippet's files are loading", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        await gate;
        return new Response(new Uint8Array([1]));
      }),
    );
    const pending = { current: 0 };
    const attach = vi.fn();

    const loading = attachSnippetFiles({
      emailAccountId: "acc-1",
      snippetId: "snip-1",
      attachments: files,
      pending,
      attach,
    });
    // A send started now finds no listed files but is still held back.
    expect(pending.current).toBe(1);
    expect(
      findAttachmentSendBlocker({
        attachments: [],
        pendingFileLoads: pending.current,
      }),
    ).toEqual({ kind: "loading" });

    release?.();
    await loading;
    expect(attach).toHaveBeenCalledOnce();
    expect(
      (attach.mock.calls[0]?.[0] as File[]).map((file) => file.name),
    ).toEqual(["a.txt", "b.txt"]);
    expect(pending.current).toBe(0);
    expect(
      findAttachmentSendBlocker({ attachments: [], pendingFileLoads: 0 }),
    ).toBeNull();
  });

  it("stops holding the send when a file cannot be loaded", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ error: "Gone" }, { status: 404 })),
    );
    const pending = { current: 0 };
    const attach = vi.fn();
    await expect(
      attachSnippetFiles({
        emailAccountId: "acc-1",
        snippetId: "snip-1",
        attachments: files,
        pending,
        attach,
      }),
    ).rejects.toThrow("Gone");
    expect(attach).not.toHaveBeenCalled();
    expect(pending.current).toBe(0);
  });

  it("does nothing for a snippet without files", async () => {
    const pending = { current: 0 };
    const attach = vi.fn();
    await attachSnippetFiles({
      emailAccountId: "acc-1",
      snippetId: "snip-1",
      attachments: [],
      pending,
      attach,
    });
    expect(attach).not.toHaveBeenCalled();
    expect(pending.current).toBe(0);
  });
});
