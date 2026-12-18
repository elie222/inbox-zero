/** @vitest-environment jsdom */

import React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ThreadMessage } from "@/components/email-list/types";
import { fetchAttachment, saveBlob } from "@/utils/attachments/download";
import { LinksAndAttachmentsDialog } from "./LinksAndAttachmentsDialog";

(globalThis as { React?: typeof React }).React = React;

const { openPreview } = vi.hoisted(() => ({ openPreview: vi.fn() }));

vi.mock("@/components/email-list/AttachmentPreview", () => ({
  useAttachmentPreview: () => openPreview,
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "acc-1" }),
}));
vi.mock("@/utils/attachments/download", () => ({
  getAttachmentUrl: ({ attachmentId }: { attachmentId: string }) =>
    `/attachments/${attachmentId}`,
  fetchAttachment: vi.fn(async () => new Blob(["x"])),
  saveBlob: vi.fn(),
}));
vi.mock("@/components/Toast", () => ({ toastError: vi.fn() }));

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (!HTMLElement.prototype.scrollIntoView)
  HTMLElement.prototype.scrollIntoView = () => {};

const message = {
  id: "msg-1",
  threadId: "thread-1",
  textHtml: `<p>Read the <a href="https://example.com/plan">project plan</a>
    or <a href="javascript:void(0)">this</a>.</p>`,
  attachments: [
    {
      attachmentId: "att-photo",
      filename: "site-photo.png",
      mimeType: "image/png",
      size: 2048,
    },
    {
      attachmentId: "att-sheet",
      filename: "figures.xlsx",
      mimeType:
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      size: 4096,
    },
  ],
} as unknown as ThreadMessage;

function renderDialog(onClose = vi.fn()) {
  render(<LinksAndAttachmentsDialog message={message} onClose={onClose} />);
  return onClose;
}

describe("LinksAndAttachmentsDialog", () => {
  let open: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    open = vi.fn();
    vi.stubGlobal("open", open);
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("lists the message's attachments and the links it can safely open", () => {
    renderDialog();

    expect(screen.getByText("site-photo.png")).toBeTruthy();
    expect(screen.getByText("figures.xlsx")).toBeTruthy();
    expect(screen.getByText("project plan")).toBeTruthy();
    expect(screen.queryByText("this")).toBeNull();
  });

  it("opens the first entry with Enter", () => {
    const onClose = renderDialog();

    fireEvent.keyDown(screen.getByLabelText("Search links and attachments"), {
      key: "Enter",
    });

    expect(onClose).toHaveBeenCalledOnce();
    expect(openPreview).toHaveBeenCalledWith({
      items: [
        {
          filename: "site-photo.png",
          mimeType: "image/png",
          size: 2048,
          url: "/attachments/att-photo",
          emailAccountId: "acc-1",
        },
      ],
      index: 0,
    });
  });

  it("opens a link in a new tab without giving it this window", () => {
    const onClose = renderDialog();

    fireEvent.click(screen.getByText("project plan"));

    expect(open).toHaveBeenCalledWith(
      "https://example.com/plan",
      "_blank",
      "noopener,noreferrer",
    );
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("downloads a file that has no preview", async () => {
    renderDialog();

    fireEvent.click(screen.getByText("figures.xlsx"));

    await waitFor(() =>
      expect(saveBlob).toHaveBeenCalledWith(expect.any(Blob), "figures.xlsx"),
    );
    expect(fetchAttachment).toHaveBeenCalledWith({
      url: "/attachments/att-sheet",
      emailAccountId: "acc-1",
    });
    expect(openPreview).not.toHaveBeenCalled();
  });

  it("closes on Cmd+O again instead of the browser's Open File", () => {
    const onClose = renderDialog();
    const event = new KeyboardEvent("keydown", {
      key: "o",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });

    fireEvent(screen.getByLabelText("Search links and attachments"), event);

    expect(event.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledOnce();
    expect(openPreview).not.toHaveBeenCalled();
  });

  it("says so when a message has nothing to open", () => {
    render(
      <LinksAndAttachmentsDialog
        message={{ ...message, textHtml: "<p>Hi</p>", attachments: [] }}
        onClose={vi.fn()}
      />,
    );

    expect(
      screen.getByText("This message has no links or attachments."),
    ).toBeTruthy();
  });
});
