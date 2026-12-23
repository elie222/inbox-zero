import { fetchAttachment } from "./download";
import { beforeEach, expect, it, vi } from "vitest";
import { createOpenedConversationAttachments } from "./opened-conversation";

vi.mock("./download", () => ({
  fetchAttachment: vi.fn(),
  getAttachmentUrl: () => "/attachment",
}));

vi.mock("./download-queue", () => ({
  queueAttachmentDownload: async ({
    download,
    signal,
  }: {
    download: (signal: AbortSignal) => Promise<unknown>;
    signal?: AbortSignal;
  }) => download(signal ?? new AbortController().signal),
}));

const MiB = 1024 * 1024;
const image = {
  filename: "image.png",
  headers: {
    "content-description": "image.png",
    "content-id": "file",
    "content-transfer-encoding": "base64",
    "content-type": "image/png",
  },
  mimeType: "image/png",
  size: MiB,
  attachmentId: "file",
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("document", { visibilityState: "visible" });
  vi.mocked(fetchAttachment).mockResolvedValue(rasterBlob());
});

it("reuses a completed thumbnail across pages until the conversation closes", async () => {
  const session = createOpenedConversationAttachments(
    "account",
    "thread",
    true,
  );
  const png = rasterBlob();
  vi.mocked(fetchAttachment).mockResolvedValue(
    new Blob([png, new Uint8Array(MiB - png.size)]),
  );
  const load = (id = "a") => session.load(id, "file", undefined, image);
  const thumbnail = await load();
  expect(thumbnail).toBeInstanceOf(Blob);
  await load("b");
  await load("c");
  session.pause();
  expect(await load()).toBe(thumbnail);
  expect(fetchAttachment).toHaveBeenCalledTimes(3);
  session.close();
  session.open();
  await load();
  expect(fetchAttachment).toHaveBeenCalledTimes(4);
});

it("shares a three MiB allowance across messages", async () => {
  const session = createOpenedConversationAttachments(
    "account",
    "thread",
    true,
  );
  const results = await Promise.all(
    ["a", "b", "c", "d"].map((id) =>
      session.load(id, "file", undefined, image),
    ),
  );
  expect(results.filter(Boolean)).toHaveLength(3);
  expect(fetchAttachment).toHaveBeenCalledTimes(3);
});

it("does not fetch when the tab is hidden or offline", async () => {
  vi.stubGlobal("document", { visibilityState: "hidden" });
  const session = createOpenedConversationAttachments(
    "account",
    "thread",
    true,
  );
  expect(await session.load("a", "file", undefined, image)).toBeUndefined();
  expect(fetchAttachment).not.toHaveBeenCalled();
});

it("fetches previewable images when the descriptor omits size", async () => {
  const session = createOpenedConversationAttachments(
    "account",
    "thread",
    true,
  );
  expect(
    await session.load("a", "file", undefined, { ...image, size: 0 }),
  ).toBeInstanceOf(Blob);
  expect(fetchAttachment).toHaveBeenCalledTimes(1);
});

it("reserves a full file budget when an attachment omits size", async () => {
  const session = createOpenedConversationAttachments(
    "account",
    "thread",
    true,
  );
  const unknown = { ...image, size: 0 };
  const results = await Promise.all(
    ["a", "b", "c", "d"].map((id) =>
      session.load(id, "file", undefined, unknown),
    ),
  );
  expect(results.filter(Boolean)).toHaveLength(3);
  expect(fetchAttachment).toHaveBeenCalledTimes(3);
});

it("does not expose MIME-spoofed documents as image previews", async () => {
  vi.mocked(fetchAttachment).mockResolvedValue(
    new Blob(
      [
        '<svg xmlns="http://www.w3.org/2000/svg"><script>document.title="changed"</script></svg>',
      ],
      { type: "image/png" },
    ),
  );
  const session = createOpenedConversationAttachments(
    "account",
    "thread",
    true,
  );
  expect(await session.load("a", "file", undefined, image)).toBeUndefined();
});

function rasterBlob() {
  return new Blob([
    new Uint8Array(
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=",
        "base64",
      ),
    ),
  ]);
}
