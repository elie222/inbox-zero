/** @vitest-environment jsdom */

import React, { createRef } from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type {
  EmailEditorHandle,
  EmailEditorSelection,
} from "@inboxzero/email-editor/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WriteWithAiBox } from "./WriteWithAiBox";

(globalThis as { React?: typeof React }).React = React;

vi.mock("@/utils/actions/ai-compose", () => ({
  writeWithAiAction: vi.fn(),
}));

afterEach(cleanup);

function editor(bodyText = "") {
  const handle = {
    focus: vi.fn(),
    getBodyText: vi.fn(() => bodyText),
    replaceBody: vi.fn(() => true),
    replaceSelection: vi.fn(() => true),
  } as unknown as EmailEditorHandle;
  const ref = createRef<EmailEditorHandle>() as {
    current: EmailEditorHandle | null;
  };
  ref.current = handle;
  return { ref, handle };
}

function renderBox({
  bodyText = "",
  selection = null,
  write = vi.fn(),
}: {
  bodyText?: string;
  selection?: EmailEditorSelection | null;
  write?: ReturnType<typeof vi.fn>;
} = {}) {
  const { ref, handle } = editor(bodyText);
  const onClose = vi.fn();
  render(
    <form onSubmit={(event) => event.preventDefault()}>
      <WriteWithAiBox
        editorRef={ref}
        emailAccountId="acc-1"
        threadId="thread-1"
        selection={selection}
        onClose={onClose}
        write={write as never}
      />
    </form>,
  );
  const input = screen.getByRole("textbox", {
    name: "What should the AI write?",
  });
  return { handle, onClose, input, write };
}

describe("WriteWithAiBox", () => {
  it("writes the reply from the instruction and replaces the message", async () => {
    const write = vi.fn(async () => ({
      data: { html: "<div>Yes, Thursday works.</div>", target: "body" },
    }));
    const { handle, onClose, input } = renderBox({ write });

    fireEvent.change(input, {
      target: { value: "Write a reply that says yes" },
    });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(write).toHaveBeenCalledWith("acc-1", {
      instruction: "Write a reply that says yes",
      draftText: "",
      selectedText: undefined,
      threadId: "thread-1",
    });
    expect(handle.replaceBody).toHaveBeenCalledWith(
      "<div>Yes, Thursday works.</div>",
    );
  });

  it("rewrites only the selected text when there is a selection", async () => {
    const selection = {
      text: "expeditiously",
      range: {} as Range,
    } as EmailEditorSelection;
    const write = vi.fn(async () => ({
      data: { html: "quickly", target: "selection" },
    }));
    const { handle, input } = renderBox({
      bodyText: "I will reply expeditiously.",
      selection,
      write,
    });

    fireEvent.change(input, { target: { value: "Simpler" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() =>
      expect(handle.replaceSelection).toHaveBeenCalledWith(
        selection,
        "quickly",
      ),
    );
    expect(write).toHaveBeenCalledWith(
      "acc-1",
      expect.objectContaining({
        draftText: "I will reply expeditiously.",
        selectedText: "expeditiously",
      }),
    );
    expect(handle.replaceBody).not.toHaveBeenCalled();
  });

  it("offers quick edits once there is a draft", async () => {
    const write = vi.fn(async () => ({
      data: { html: "<div>Short.</div>", target: "body" },
    }));
    const { handle } = renderBox({ bodyText: "A long draft", write });

    fireEvent.click(screen.getByRole("button", { name: "Make it shorter" }));

    await waitFor(() => expect(handle.replaceBody).toHaveBeenCalled());
    expect(write).toHaveBeenCalledWith(
      "acc-1",
      expect.objectContaining({ instruction: "Make it shorter" }),
    );
  });

  it("shows the server's error and keeps the draft", async () => {
    const write = vi.fn(async () => ({ serverError: "AI is not enabled" }));
    const { handle, onClose, input } = renderBox({ write });

    fireEvent.change(input, { target: { value: "Say hi" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(handle.replaceBody).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes on Escape and on ⌘J without writing", () => {
    const write = vi.fn();
    const first = renderBox({ write });
    fireEvent.keyDown(first.input, { key: "Escape" });
    expect(first.onClose).toHaveBeenCalledOnce();
    expect(first.handle.focus).toHaveBeenCalled();
    cleanup();

    const second = renderBox({ write });
    fireEvent.keyDown(second.input, { key: "j", metaKey: true });
    expect(second.onClose).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
  });

  it("never submits, and so never sends, the email form on Enter", () => {
    const onSubmit = vi.fn();
    const { ref } = editor();
    render(
      <form onSubmit={onSubmit}>
        <WriteWithAiBox
          editorRef={ref}
          emailAccountId="acc-1"
          selection={null}
          onClose={vi.fn()}
          write={vi.fn(async () => ({})) as never}
        />
      </form>,
    );
    const input = screen.getByRole("textbox", {
      name: "What should the AI write?",
    });
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    input.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
