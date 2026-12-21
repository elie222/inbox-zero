// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SIGNATURE_FIXTURES } from "../../fixtures/email-html";
import {
  EmailEditor,
  type EmailEditorHandle,
  type EmailEditorProps,
} from "../EmailEditor";

afterEach(cleanup);

// jsdom has no layout; the editor only needs a rect to position popovers.
Range.prototype.getBoundingClientRect = () => new DOMRect();

const QUOTE = {
  id: "quote",
  kind: "quote" as const,
  html: "<div>On Monday, Sender wrote:</div><blockquote>Earlier message</blockquote>",
};
const SIGNATURE = {
  id: "signature",
  kind: "signature" as const,
  html: SIGNATURE_FIXTURES.tableWithLogo,
};

describe("Squire email editor", () => {
  it("sends an untouched draft exactly as loaded", async () => {
    const initialHtml = "<div>Draft body<!--[if mso]>x<![endif]--></div>";
    const { handle, textbox } = await renderEditor({
      initialHtml,
      mode: "original",
      preservedBlocks: [SIGNATURE, QUOTE],
    });

    expect(textbox().textContent).toContain("Draft body");
    expect(handle().getValue()).toEqual({
      editableHtml: initialHtml,
      inlineContentIds: [],
      mode: "original",
      preservedBlockIds: ["signature", "quote"],
    });
  });

  it("keeps the collapsed signature out of the editable area", async () => {
    const { textbox } = await renderEditor({
      preservedBlocks: [SIGNATURE, QUOTE],
    });

    expect(textbox().textContent).not.toContain("Example Person");
    expect(
      screen.getByRole("button", { name: "Show signature and quoted message" }),
    ).toBeTruthy();
  });

  it("shows the full signature for editing when expanded", async () => {
    const { textbox } = await renderEditor({ preservedBlocks: [SIGNATURE] });

    fireEvent.click(screen.getByRole("button", { name: "Show signature" }));

    const signature = textbox().querySelector("[data-smartmail]");
    expect(signature?.querySelector("table")).toBeTruthy();
    expect(signature?.textContent).toContain("Head of Examples");
  });

  it("includes the collapsed signature in the edited body", async () => {
    const { handle } = await renderEditor({
      preservedBlocks: [SIGNATURE, QUOTE],
    });

    act(() => {
      handle().insertText("Hello");
    });
    const value = handle().getValue();

    expect(value.mode).toBe("edited");
    expect(value.preservedBlockIds).toEqual(["quote"]);
    expect(value.editableHtml).toContain("Hello");
    expect(value.editableHtml).toContain(
      '<div data-smartmail="gmail_signature">',
    );
    expect(value.editableHtml).toContain("<table");
    expect(value.editableHtml).toContain('cellpadding="0"');
  });

  it("removes the signature from the sent body", async () => {
    const { handle, textbox } = await renderEditor({
      preservedBlocks: [SIGNATURE],
    });

    fireEvent.click(screen.getByRole("button", { name: "Show signature" }));
    await deleteSignature(textbox());

    expect(textbox().querySelector("[data-smartmail]")).toBeNull();
    expect(screen.queryByRole("button", { name: /signature/u })).toBeNull();
    const value = handle().getValue();
    expect(value.mode).toBe("edited");
    expect(value.editableHtml).not.toContain("Example Person");
    expect(value.preservedBlockIds).toEqual([]);
  });

  it("reads the message text without the signature or quote", async () => {
    const { handle } = await renderEditor({
      initialHtml: "<div>First line</div><div><br></div><div>Second</div>",
      preservedBlocks: [SIGNATURE, QUOTE],
    });
    expect(handle().getBodyText()).toBe("First line\n\nSecond");

    fireEvent.click(
      screen.getByRole("button", { name: "Show signature and quoted message" }),
    );
    expect(handle().getBodyText()).toBe("First line\n\nSecond");
  });

  it("replaces the message above a shown signature, undoably", async () => {
    const { handle, textbox } = await renderEditor({
      initialHtml: "<div>Old draft</div>",
      preservedBlocks: [SIGNATURE],
    });
    fireEvent.click(screen.getByRole("button", { name: "Show signature" }));

    act(() => {
      handle().replaceBody(
        "<div>New reply</div><div><br></div><div>Thanks</div>",
      );
    });

    expect(textbox().textContent).toContain("New reply");
    expect(textbox().textContent).not.toContain("Old draft");
    expect(textbox().querySelector("[data-smartmail]")).toBeTruthy();
    expect(handle().getValue().editableHtml).toContain("Example Person");

    act(() => {
      fireEvent.keyDown(textbox(), { key: "z", ctrlKey: true });
    });
    expect(textbox().textContent).toContain("Old draft");
    expect(textbox().textContent).not.toContain("New reply");
  });

  it("sanitizes HTML that replaces the message", async () => {
    const { handle, textbox } = await renderEditor({ initialHtml: "" });

    act(() => {
      handle().replaceBody(
        '<div>Hi<img src="x" onerror="alert(1)"><script>alert(2)</script><a href="javascript:alert(3)">x</a></div>',
      );
    });

    expect(textbox().innerHTML).not.toContain("onerror");
    expect(textbox().innerHTML).not.toContain("<script");
    expect(textbox().innerHTML).not.toContain("javascript:");
    expect(textbox().textContent).toContain("Hi");
  });

  it("replaces a captured selection after focus has moved away", async () => {
    const { handle, textbox } = await renderEditor({
      initialHtml: "<div>Please reply expeditiously today</div>",
    });
    const text = textbox().querySelector("div")?.firstChild as Text;
    const range = document.createRange();
    range.setStart(text, "Please reply ".length);
    range.setEnd(text, "Please reply expeditiously".length);
    act(() => {
      textbox().focus();
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      fireEvent.keyUp(textbox(), { key: "Shift" });
    });

    const captured = handle().captureSelection();
    expect(captured?.text).toBe("expeditiously");
    window.getSelection()?.removeAllRanges();

    act(() => {
      if (captured) handle().replaceSelection(captured, "quickly");
    });
    expect(textbox().textContent?.replace(/\u00a0/gu, " ")).toContain(
      "Please reply quickly today",
    );
  });

  it("captures nothing when no text is selected", async () => {
    const { handle } = await renderEditor({ initialHtml: "<div>Hello</div>" });
    expect(handle().captureSelection()).toBeNull();
  });

  it("keeps the signature when undo goes back past expanding it", async () => {
    const { handle, textbox, onStateChange } = await renderEditor({
      preservedBlocks: [SIGNATURE],
    });
    fireEvent.click(screen.getByRole("button", { name: "Show signature" }));
    act(() => {
      handle().insertText("Hello");
    });

    act(() => {
      fireEvent.keyDown(textbox(), { key: "z", ctrlKey: true });
      fireEvent.keyDown(textbox(), { key: "z", ctrlKey: true });
    });

    expect(textbox().querySelector("[data-smartmail]")).toBeTruthy();
    expect(handle().getValue().editableHtml).toContain("Example Person");
    expect(onStateChange).toHaveBeenCalled();
  });

  it("sends no trailing line break after the signature is deleted", async () => {
    const { handle, textbox } = await renderEditor({
      preservedBlocks: [SIGNATURE],
    });
    fireEvent.click(screen.getByRole("button", { name: "Show signature" }));
    act(() => {
      handle().insertText("Draft body");
    });

    await deleteSignature(textbox());

    expect(handle().getValue().editableHtml).toBe("<div>Draft body</div>");
  });

  it("sends a typed URL as a link even when nothing was typed after it", async () => {
    const { handle, textbox } = await renderEditor({
      initialHtml: "<div>Body</div>",
      mode: "original",
    });
    // Squire links a URL only once a space or Enter follows it, so a URL at
    // the end of the message reaches send as plain text.
    const typed = document.createElement("div");
    typed.textContent = "See example.com/settings";
    await act(async () => {
      textbox().append(typed);
    });

    const { editableHtml } = handle().getValue();
    expect(editableHtml).toContain(
      '<a href="http://example.com/settings" rel="noopener noreferrer" target="_blank">example.com/settings</a>',
    );
  });

  it("keeps a line break inside inline content followed by more text", async () => {
    const { handle } = await renderEditor({
      initialHtml:
        "<div><b>123 Main St<br></b><i>Springfield</i></div><div>Body</div>",
      mode: "original",
    });
    act(() => {
      handle().insertText("x");
    });

    expect(handle().getValue().editableHtml).toContain(
      "123 Main St<br></b><i>Springfield",
    );
  });

  it("undoes and redoes removing the signature", async () => {
    const { handle, textbox } = await renderEditor({
      preservedBlocks: [SIGNATURE],
    });
    fireEvent.click(screen.getByRole("button", { name: "Show signature" }));
    await deleteSignature(textbox());
    expect(textbox().querySelector("[data-smartmail]")).toBeNull();

    await act(async () => {
      fireEvent.keyDown(textbox(), { key: "z", ctrlKey: true });
    });
    expect(textbox().querySelector("[data-smartmail]")).toBeTruthy();
    expect(handle().getValue().editableHtml).toContain("Example Person");

    await act(async () => {
      fireEvent.keyDown(textbox(), { key: "y", ctrlKey: true });
    });
    expect(textbox().querySelector("[data-smartmail]")).toBeNull();
    const value = handle().getValue();
    expect(value.editableHtml).not.toContain("Example Person");
    expect(value.preservedBlockIds).not.toContain("signature");
  });

  it("returns to the untouched draft when every edit is undone", async () => {
    const initialHtml = "<div>Original</div>";
    const { handle, textbox } = await renderEditor({
      initialHtml,
      mode: "original",
    });
    await act(async () => {
      handle().insertText(" more");
    });
    expect(handle().getValue().mode).toBe("edited");

    await act(async () => {
      fireEvent.keyDown(textbox(), { key: "z", ctrlKey: true });
    });

    expect(handle().getValue()).toMatchObject({
      editableHtml: initialHtml,
      mode: "original",
    });
  });

  it("stays untouched after an undo with nothing to undo", async () => {
    const initialHtml = "<div>Original</div>";
    const { handle, textbox } = await renderEditor({
      initialHtml,
      mode: "original",
    });

    act(() => {
      fireEvent.keyDown(textbox(), { key: "z", ctrlKey: true });
    });

    expect(handle().getValue()).toMatchObject({
      editableHtml: initialHtml,
      mode: "original",
    });
  });

  it("adds no blank lines across expanding and collapsing the signature", async () => {
    const { handle } = await renderEditor({
      initialHtml: "<div>Body</div>",
      mode: "original",
      preservedBlocks: [
        { id: "signature", kind: "signature", html: "<div>Sig</div>" },
      ],
    });

    for (let cycle = 0; cycle < 3; cycle++) {
      fireEvent.click(await screen.findByRole("button", { name: /^Show/u }));
      await act(async () => {
        handle().insertText("x");
      });
      fireEvent.click(await screen.findByRole("button", { name: /^Hide/u }));
      await act(async () => {});
    }

    expect(handle().getValue().editableHtml).toBe(
      '<div>Bodyxxx</div><div data-smartmail="gmail_signature"><div><br></div><div>Sig</div></div>',
    );
  });

  it("replaces a collapsed signature and keeps the message", async () => {
    const { handle, textbox } = await renderEditor({
      initialHtml: "<div>Body</div>",
      mode: "original",
      preservedBlocks: [
        { id: "signature", kind: "signature", html: "<div>Old</div>" },
      ],
    });

    await act(async () => {
      handle().replaceSignature("<div>New</div>");
    });

    expect(textbox().textContent).toBe("Body");
    const value = handle().getValue();
    expect(value.preservedBlockIds).not.toContain("signature");
    expect(value.editableHtml).toBe(
      '<div>Body</div><div data-smartmail="gmail_signature"><div><br></div><div>New</div></div>',
    );
  });

  it("replaces a shown signature in place", async () => {
    const { handle, textbox } = await renderEditor({
      initialHtml: "<div>Body</div>",
      mode: "original",
      preservedBlocks: [
        { id: "signature", kind: "signature", html: "<div>Old</div>" },
      ],
    });
    fireEvent.click(await screen.findByRole("button", { name: /^Show/u }));

    await act(async () => {
      handle().replaceSignature("<div>New</div>");
    });

    expect(textbox().textContent).toContain("New");
    expect(textbox().textContent).not.toContain("Old");
  });

  it("swaps in an image signature that shows proxied and sends its original URL", async () => {
    const resolveRemoteImages = vi.fn(async (sources: string[]) =>
      Object.fromEntries(
        sources.map((source) => [
          source,
          `/api/image-proxy?u=${encodeURIComponent(source)}`,
        ]),
      ),
    );
    const { handle, textbox } = await renderEditor({
      initialHtml: "<div>Body</div>",
      mode: "original",
      preservedBlocks: [
        { id: "signature", kind: "signature", html: "<div>Old</div>" },
      ],
      resolveRemoteImages,
    });
    fireEvent.click(await screen.findByRole("button", { name: /^Show/u }));

    await act(async () => {
      handle().replaceSignature(SIGNATURE_FIXTURES.tableWithLogo);
    });

    const logo = textbox().querySelector("[data-smartmail] table img");
    expect(logo?.getAttribute("src")).toBe(
      "/api/image-proxy?u=https%3A%2F%2Fassets.example.com%2Flogo.png",
    );
    const { editableHtml } = handle().getValue();
    expect(editableHtml).toContain('src="https://assets.example.com/logo.png"');
    expect(editableHtml).toContain('alt="Example Company"');
    expect(editableHtml).toContain("<table");
    expect(editableHtml).not.toContain("image-proxy");
    expect(editableHtml).not.toContain("data-original-src");
    expect(editableHtml).not.toContain("Old");
  });

  it.each(
    Object.entries(SIGNATURE_FIXTURES),
  )("keeps a %s signature intact when swapped in while collapsed", async (_name, html) => {
    const { handle, textbox } = await renderEditor({
      initialHtml: "<div>Body</div>",
      mode: "original",
      preservedBlocks: [
        { id: "signature", kind: "signature", html: "<div>Old</div>" },
      ],
    });

    await act(async () => {
      handle().replaceSignature(html);
    });

    expect(textbox().textContent).toBe("Body");
    const sent = new DOMParser().parseFromString(
      handle().getValue().editableHtml,
      "text/html",
    );
    const signature = sent.querySelector("[data-smartmail]");
    const expected = new DOMParser().parseFromString(html, "text/html").body;
    expect(signature?.textContent?.replace(/\s+/gu, "")).toBe(
      expected.textContent?.replace(/\s+/gu, ""),
    );
    expect(signature?.querySelectorAll("img").length).toBe(
      expected.querySelectorAll("img").length,
    );
    expect(sent.body.textContent).not.toContain("Old");
  });

  it("adds a signature to a message without one and removes it again", async () => {
    const { handle } = await renderEditor({
      initialHtml: "<div>Body</div>",
      mode: "original",
    });

    await act(async () => {
      handle().replaceSignature("<div>New</div>");
    });
    expect(screen.getByRole("button", { name: "Show signature" })).toBeTruthy();
    expect(handle().getValue().editableHtml).toContain("New");

    await act(async () => {
      handle().replaceSignature("");
    });
    expect(screen.queryByRole("button", { name: /signature/u })).toBeNull();
    expect(handle().getValue().editableHtml).not.toContain("New");
  });

  it("keeps text typed below the signature below it when collapsed", async () => {
    const { handle, textbox } = await renderEditor({
      initialHtml: "<div>Body</div>",
      mode: "original",
      preservedBlocks: [
        { id: "signature", kind: "signature", html: "<div>Sig</div>" },
      ],
    });
    fireEvent.click(await screen.findByRole("button", { name: /^Show/u }));
    const postscript = document.createElement("div");
    postscript.textContent = "PS";
    await act(async () => {
      textbox().append(postscript);
    });

    fireEvent.click(await screen.findByRole("button", { name: /^Hide/u }));
    await act(async () => {});

    expect(textbox().textContent).toBe("Body");
    expect(handle().getValue().editableHtml).toMatch(
      /<div data-smartmail="gmail_signature">.*Sig.*<\/div><div>PS<\/div>$/u,
    );
  });

  it("does not treat signature markers in other content as the signature", async () => {
    const { textbox } = await renderEditor({
      initialHtml:
        '<div>Forwarded<div data-smartmail="gmail_signature">Someone else</div></div>',
      mode: "original",
      preservedBlocks: [
        { id: "signature", kind: "signature", html: "<div>Mine</div>" },
      ],
    });

    expect(textbox().textContent).toContain("Someone else");
    fireEvent.click(await screen.findByRole("button", { name: /^Show/u }));
    expect(textbox().textContent).toContain("Mine");
  });

  it("strips signature markers from inserted HTML", async () => {
    const { handle, textbox } = await renderEditor({});

    await act(async () => {
      handle().insertHtml(
        '<div data-smartmail="gmail_signature">Snippet</div>',
      );
    });

    expect(textbox().textContent).toContain("Snippet");
    expect(textbox().querySelector("[data-smartmail]")).toBeNull();
    expect(screen.queryByRole("button", { name: /signature/u })).toBeNull();
  });

  it.each(
    ["Backspace", "Delete"].flatMap((key) =>
      ["<br>", "   ", "&nbsp;"].map((blank) => ({ key, blank })),
    ),
  )("breaks out of a blank quoted line ($blank) with $key without deleting adjacent text", async ({
    key,
    blank,
  }) => {
    const { textbox, handle } = await renderEditor({
      initialHtml: `<blockquote><div>First question</div><div>${blank}</div><div>Second question</div></blockquote>`,
    });
    const emptyLine = textbox().querySelector("blockquote > div:nth-child(2)");
    if (!emptyLine) throw new Error("Missing empty quoted line");
    act(() => textbox().focus());
    const range = document.createRange();
    range.selectNodeContents(emptyLine);
    range.collapse(true);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);

    await act(async () => {
      fireEvent.keyDown(textbox(), { key });
    });
    expect(textbox().querySelectorAll("blockquote")).toHaveLength(2);

    await act(async () => {
      fireEvent.keyDown(textbox(), { key: "z", ctrlKey: true });
    });
    expect(textbox().querySelectorAll("blockquote")).toHaveLength(1);
    expect(textbox().querySelector("blockquote")?.children).toHaveLength(3);

    await act(async () => {
      fireEvent.keyDown(textbox(), { key: "y", ctrlKey: true });
    });
    act(() => handle().insertText("My answer"));

    expect(textbox().querySelectorAll("blockquote")).toHaveLength(2);
    expect(textbox().querySelectorAll("blockquote")[0].textContent).toBe(
      "First question",
    );
    expect(textbox().querySelectorAll("blockquote")[1].textContent).toBe(
      "Second question",
    );
    expect(textbox().children[1].textContent?.trim()).toBe("My answer");
  });

  it.each([
    {
      tag: "ul",
      html: "<ul><li><br></li><li>Keep this</li></ul>",
      selector: "li",
    },
    {
      tag: "table",
      html: "<table><tbody><tr><td><br></td><td>Keep this</td></tr></tbody></table>",
      selector: "td",
    },
  ])("keeps an empty quoted $tag inside its quote when deleting", async ({
    tag,
    html,
    selector,
  }) => {
    const { textbox } = await renderEditor({
      initialHtml: `<blockquote><div>Before</div>${html}<div>After</div></blockquote>`,
    });
    act(() => textbox().focus());
    // jsdom does not implement inherited editability, which Squire checks
    // before merging the next block during normal deletion.
    for (const element of textbox().querySelectorAll("*")) {
      Object.defineProperty(element, "isContentEditable", { value: true });
    }
    const emptyBlock = textbox().querySelector(selector);
    if (!emptyBlock) throw new Error("Missing structural block");
    const range = document.createRange();
    range.selectNodeContents(emptyBlock);
    range.collapse(true);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);

    await act(async () => {
      fireEvent.keyDown(textbox(), { key: "Delete" });
    });

    expect(textbox().querySelectorAll("blockquote")).toHaveLength(1);
    expect(textbox().querySelector(`blockquote ${tag}`)?.textContent).toContain(
      "Keep this",
    );
    expect(textbox().querySelector(`:scope > ${tag}`)).toBeNull();
  });

  it("quotes text and leaves the caret on a new line below it", async () => {
    const { handle, textbox } = await renderEditor({});

    act(() => {
      handle().insertQuote("First <line>\nSecond line");
      handle().insertText("My answer");
    });

    expect(textbox().innerHTML).toBe(
      "<blockquote><div>First &lt;line&gt;</div><div>Second line</div></blockquote><div>My answer</div>",
    );
  });

  it("keeps a quote off a line that already has text", async () => {
    const { handle } = await renderEditor({
      initialHtml: "<div>Thanks</div>",
      mode: "edited",
    });

    act(() => {
      handle().insertQuote("Quoted");
      handle().insertText("Reply");
    });

    expect(handle().getValue().editableHtml).toBe(
      "<div>Thanks</div><blockquote><div>Quoted</div></blockquote><div>Reply</div>",
    );
  });

  it("collapses a signature restored from an earlier session", async () => {
    const { handle, textbox } = await renderEditor({
      initialHtml:
        '<div>Reply</div><div data-smartmail="gmail_signature"><div>Example Person</div></div>',
      mode: "edited",
    });

    expect(textbox().textContent).toBe("Reply");
    expect(screen.getByRole("button", { name: "Show signature" })).toBeTruthy();
    act(() => {
      handle().insertText("!");
    });
    expect(handle().getValue().editableHtml).toContain(
      '<div data-smartmail="gmail_signature"><div>Example Person</div></div>',
    );
  });

  it("sanitizes loaded and inserted HTML", async () => {
    const { handle, textbox } = await renderEditor({
      initialHtml:
        '<div onclick="alert(1)">Hi<img src="x" onerror="alert(1)"><script>alert(1)</script></div>',
      mode: "original",
    });
    act(() => {
      handle().insertHtml(
        '<a href="javascript:alert(1)">bad</a><iframe></iframe>',
      );
    });

    const html = textbox().innerHTML;
    expect(html).not.toMatch(/onclick|onerror|<script|<iframe|javascript:/u);
    expect(handle().getValue().editableHtml).not.toMatch(
      /onclick|onerror|<script|<iframe|javascript:/u,
    );
  });

  it("shows remote images through the resolver and sends the original URL", async () => {
    const resolveRemoteImages = vi.fn(async (sources: string[]) =>
      Object.fromEntries(
        sources.map((source) => [
          source,
          `/api/image-proxy?u=${encodeURIComponent(source)}`,
        ]),
      ),
    );
    const { handle, textbox } = await renderEditor({
      initialHtml:
        '<div>Hi <img src="https://assets.example.com/a.png" alt="A"></div>',
      mode: "original",
      resolveRemoteImages,
    });

    await act(async () => {});

    expect(resolveRemoteImages).toHaveBeenCalledWith([
      "https://assets.example.com/a.png",
    ]);
    expect(textbox().querySelector("img")?.getAttribute("src")).toBe(
      "/api/image-proxy?u=https%3A%2F%2Fassets.example.com%2Fa.png",
    );
    act(() => {
      handle().insertText("!");
    });
    const { editableHtml } = handle().getValue();
    expect(editableHtml).toContain('src="https://assets.example.com/a.png"');
    expect(editableHtml).not.toContain("image-proxy");
    expect(editableHtml).not.toContain("data-original-src");
  });

  it("leaves remote images unloaded without a resolver", async () => {
    const { textbox } = await renderEditor({
      initialHtml:
        '<div><img src="https://assets.example.com/a.png" alt="A"></div>',
      mode: "original",
    });

    expect(textbox().querySelector("img")?.hasAttribute("src")).toBe(false);
  });

  it("inserts, reports and removes inline images", async () => {
    const { handle, onStateChange } = await renderEditor({});

    // Squire reports edits from a MutationObserver.
    await act(async () => {
      handle().insertInlineImage({
        alt: "Chart",
        contentId: "chart@example",
        previewUrl: "blob:https://app.example/chart",
      });
    });
    expect(handle().getValue().inlineContentIds).toEqual(["chart@example"]);
    expect(onStateChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ inlineContentIds: ["chart@example"] }),
    );

    act(() => {
      expect(handle().removeInlineImage("chart@example")).toBe(true);
    });
    expect(handle().getValue().inlineContentIds).toEqual([]);
  });

  it("reports a slash trigger and replaces it with a snippet", async () => {
    const onSlashTrigger = vi.fn();
    const { handle } = await renderEditor({ onSlashTrigger });

    await act(async () => {
      handle().insertText("Hi /sig");
    });

    expect(onSlashTrigger).toHaveBeenLastCalledWith(
      expect.objectContaining({ query: "sig" }),
    );
    act(() => {
      expect(handle().replaceSlashTrigger("<b>Snippet</b>")).toBe(true);
    });
    const { editableHtml } = handle().getValue();
    expect(editableHtml).toMatch(/Hi(?:&nbsp;| )<b>Snippet<\/b>/u);
    expect(editableHtml).not.toContain("/sig");
    expect(onSlashTrigger).toHaveBeenLastCalledWith(null);
  });

  it("ignores slashes inside words", async () => {
    const onSlashTrigger = vi.fn();
    const { handle } = await renderEditor({ onSlashTrigger });

    await act(async () => {
      handle().insertText("and/or");
    });

    expect(onSlashTrigger).not.toHaveBeenCalledWith(
      expect.objectContaining({ query: expect.any(String) }),
    );
  });

  it("leaves keys that confirm IME composition to the input method", async () => {
    const onSlashKeyDown = vi.fn(() => true);
    const { handle, textbox } = await renderEditor({
      onSlashKeyDown,
      onSlashTrigger: vi.fn(),
    });
    await act(async () => {
      handle().insertText("/");
    });

    const composing = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      isComposing: true,
      key: "Enter",
    });
    textbox().dispatchEvent(composing);
    textbox().dispatchEvent(new CompositionEvent("compositionend"));
    const justAfter = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
    });
    textbox().dispatchEvent(justAfter);

    expect(onSlashKeyDown).not.toHaveBeenCalled();
    expect(composing.defaultPrevented).toBe(false);
    expect(justAfter.defaultPrevented).toBe(false);
  });

  it("forwards picker keys and dismisses the trigger on Escape", async () => {
    const onSlashTrigger = vi.fn();
    const onSlashKeyDown = vi.fn(
      (event: KeyboardEvent) => event.key === "Enter",
    );
    const { handle, textbox } = await renderEditor({
      onSlashKeyDown,
      onSlashTrigger,
    });
    await act(async () => {
      handle().insertText("/");
    });

    const enter = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
    });
    textbox().dispatchEvent(enter);
    expect(onSlashKeyDown).toHaveBeenCalled();
    expect(enter.defaultPrevented).toBe(true);

    act(() => {
      fireEvent.keyDown(textbox(), { key: "Escape" });
    });
    expect(onSlashTrigger).toHaveBeenLastCalledWith(null);
  });

  it("opens the snippet picker from a semicolon at the start of a word", async () => {
    const onSlashTrigger = vi.fn();
    const { handle } = await renderEditor({ onSlashTrigger });

    await act(async () => {
      handle().insertText("Hi ;sig");
    });

    expect(onSlashTrigger).toHaveBeenLastCalledWith(
      expect.objectContaining({ character: ";", query: "sig" }),
    );
    act(() => {
      expect(handle().replaceSlashTrigger("<b>Snippet</b>")).toBe(true);
    });
    expect(handle().getValue().editableHtml).not.toContain(";sig");
  });

  it("leaves semicolons in prose and winks alone", async () => {
    const onSlashTrigger = vi.fn();
    const { handle } = await renderEditor({ onSlashTrigger });

    await act(async () => {
      handle().insertText("first; second ;)");
    });

    expect(onSlashTrigger).not.toHaveBeenCalledWith(
      expect.objectContaining({ query: expect.any(String) }),
    );
  });

  it("suggests emoji for a colon and a name, and inserts one on Enter", async () => {
    const { handle, textbox } = await renderEditor({});

    await act(async () => {
      handle().insertText("Thanks :thumbs");
    });

    const picker = screen.getByRole("listbox", { name: "Emoji" });
    expect(picker.textContent).toContain(":thumbsup:");
    const enter = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
    });
    await act(async () => {
      textbox().dispatchEvent(enter);
    });

    expect(enter.defaultPrevented).toBe(true);
    expect(textbox().textContent).toMatch(/Thanks[\s\u00a0]👍/u);
    expect(textbox().textContent).not.toContain(":thumbs");
    expect(screen.queryByRole("listbox", { name: "Emoji" })).toBeNull();
  });

  it("never treats times or words before a colon as emoji names", async () => {
    const { handle } = await renderEditor({});

    for (const text of ["Meet at 10:30", " Re:ab", " :)", " :a"]) {
      await act(async () => {
        handle().insertText(text);
      });
      expect(screen.queryByRole("listbox", { name: "Emoji" })).toBeNull();
    }
  });

  it("turns a finished :name: into its emoji", async () => {
    const { handle, textbox } = await renderEditor({});

    await act(async () => {
      handle().insertText("Done :tada:");
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(textbox().textContent).toMatch(/Done[\s\u00a0]🎉/u);
    expect(textbox().textContent).not.toContain(":tada:");
  });

  it("closes the emoji list on Escape and keeps the typed text", async () => {
    const { handle, textbox } = await renderEditor({});

    await act(async () => {
      handle().insertText(":smi");
    });
    act(() => {
      fireEvent.keyDown(textbox(), { key: "Escape" });
    });

    expect(screen.queryByRole("listbox", { name: "Emoji" })).toBeNull();
    expect(textbox().textContent).toContain(":smi");
  });

  it("applies Superhuman's formatting keys to the selection", async () => {
    const { handle, textbox } = await renderEditor({});
    await act(async () => {
      handle().insertText("Line");
    });
    const selectAll = () => {
      const selection = window.getSelection();
      selection?.selectAllChildren(textbox().firstElementChild as Element);
    };

    selectAll();
    act(() => {
      fireEvent.keyDown(textbox(), { key: "X", ctrlKey: true, shiftKey: true });
    });
    expect(textbox().querySelector("s")?.textContent).toBe("Line");

    act(() => {
      fireEvent.keyDown(textbox(), {
        code: "Digit7",
        ctrlKey: true,
        key: "&",
        shiftKey: true,
      });
    });
    expect(textbox().querySelector("ol li")).toBeTruthy();
    act(() => {
      fireEvent.keyDown(textbox(), {
        code: "Digit7",
        ctrlKey: true,
        key: "&",
        shiftKey: true,
      });
    });
    expect(textbox().querySelector("ol")).toBeNull();

    act(() => {
      fireEvent.keyDown(textbox(), {
        code: "Digit9",
        ctrlKey: true,
        key: "(",
        shiftKey: true,
      });
    });
    expect(textbox().querySelector("blockquote")).toBeTruthy();
    act(() => {
      fireEvent.keyDown(textbox(), {
        code: "Digit9",
        ctrlKey: true,
        key: "(",
        shiftKey: true,
      });
    });
    expect(textbox().querySelector("blockquote")).toBeNull();
  });

  it("colours the selection from the keyboard palette", async () => {
    const { handle, textbox } = await renderEditor({});
    await act(async () => {
      handle().insertText("Alert");
    });
    window
      .getSelection()
      ?.selectAllChildren(textbox().firstElementChild as Element);

    act(() => {
      fireEvent.keyDown(textbox(), { key: "o", ctrlKey: true });
    });
    expect(screen.getByRole("listbox", { name: "Text color" })).toBeTruthy();
    act(() => {
      fireEvent.keyDown(textbox(), { key: "3" });
    });

    expect(screen.queryByRole("listbox", { name: "Text color" })).toBeNull();
    const span = textbox().querySelector<HTMLElement>("span[style]");
    expect(span?.textContent).toBe("Alert");
    expect(span?.style.color).toBe("rgb(220, 38, 38)");
  });

  it("adds lines above the message as one undoable step", async () => {
    const onHistoryChange = vi.fn();
    const { handle, textbox } = await renderEditor({ onHistoryChange });
    await act(async () => {
      handle().insertText("Body text");
    });

    act(() => {
      expect(handle().prependHtml("<div>Intro line</div>")).toBe(true);
    });
    expect(textbox().firstElementChild?.textContent).toBe("Intro line");
    expect(handle().getValue().editableHtml).toContain("Body text");

    await act(async () => {
      fireEvent.keyDown(textbox(), { key: "z", ctrlKey: true });
    });
    expect(textbox().textContent).not.toContain("Intro line");
    expect(textbox().textContent).toContain("Body text");
    expect(onHistoryChange).toHaveBeenLastCalledWith("undo");

    await act(async () => {
      fireEvent.keyDown(textbox(), { key: "y", ctrlKey: true });
    });
    expect(textbox().firstElementChild?.textContent).toBe("Intro line");
    expect(onHistoryChange).toHaveBeenLastCalledWith("redo");
  });

  it("removes the leading line as one undoable step", async () => {
    const onHistoryChange = vi.fn();
    const historyDuringState: boolean[] = [];
    let editorHandle: (() => EmailEditorHandle) | undefined;
    const { handle, textbox } = await renderEditor({
      onHistoryChange,
      onStateChange: () => {
        if (editorHandle)
          historyDuringState.push(editorHandle().isChangingHistory());
      },
    });
    editorHandle = handle;
    await act(async () => {
      handle().insertText("Body text");
    });
    act(() => {
      handle().prependHtml("<div>Intro line</div><div><br></div>");
    });
    expect(handle().getLeadingHtml()).toBe("<div>Intro line</div>");
    expect(handle().isChangingHistory()).toBe(false);

    // A line that differs is left alone.
    act(() => {
      expect(handle().removeLeadingLine("Other line")).toBe(false);
    });
    act(() => {
      expect(handle().removeLeadingLine("Intro line")).toBe(true);
    });
    expect(textbox().textContent).not.toContain("Intro line");
    expect(textbox().firstElementChild?.textContent).toBe("Body text");
    expect(handle().getLeadingHtml()).toContain("Body text");

    historyDuringState.length = 0;
    await act(async () => {
      fireEvent.keyDown(textbox(), { key: "z", ctrlKey: true });
    });
    expect(textbox().firstElementChild?.textContent).toBe("Intro line");
    expect(onHistoryChange).toHaveBeenLastCalledWith("undo");
    // The state change an undo causes reports that it came from history.
    expect(historyDuringState).toContain(true);
    expect(handle().isChangingHistory()).toBe(false);
  });

  it("treats a host with a port as a web address", async () => {
    const { textbox } = await renderEditor({});
    act(() => {
      fireEvent.keyDown(textbox(), { key: "k", ctrlKey: true });
    });
    fireEvent.change(screen.getByLabelText("Link address"), {
      target: { value: "example.com:8080/docs" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    expect(textbox().querySelector("a")?.getAttribute("href")).toBe(
      "https://example.com:8080/docs",
    );
  });

  it("adds a link from the keyboard shortcut", async () => {
    const { handle, textbox } = await renderEditor({});
    act(() => {
      handle().insertText("Read ");
    });

    act(() => {
      fireEvent.keyDown(textbox(), { key: "k", ctrlKey: true });
    });
    const dialog = screen.getByRole("dialog", { name: "Add link" });
    fireEvent.change(dialog.querySelector("input") as HTMLInputElement, {
      target: { value: "example.com/docs" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    expect(screen.queryByRole("dialog")).toBeNull();
    const link = textbox().querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://example.com/docs");
    expect(link?.textContent).toBe("https://example.com/docs");
  });

  it.each([
    "ftp://files.example.com",
    "ftp:files",
  ])("rejects links with unsupported schemes: %s", async (address) => {
    const { textbox } = await renderEditor({});

    act(() => {
      fireEvent.keyDown(textbox(), { key: "k", ctrlKey: true });
    });
    fireEvent.change(screen.getByLabelText("Link address"), {
      target: { value: address },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    expect(screen.getByRole("alert").textContent).toContain("safe");
    expect(textbox().querySelector("a")).toBeNull();
  });

  it("asks for an address before adding a link", async () => {
    const { textbox } = await renderEditor({});

    act(() => {
      fireEvent.keyDown(textbox(), { key: "k", ctrlKey: true });
    });
    fireEvent.change(screen.getByLabelText("Link address"), {
      target: { value: "   " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    expect(screen.getByRole("alert").textContent).toContain("safe");
    expect(textbox().querySelector("a")).toBeNull();
  });

  it("hands pasted image files to the app instead of inserting them", async () => {
    const onImageFiles = vi.fn();
    const { textbox } = await renderEditor({ onImageFiles });
    const file = new File(["x"], "photo.png", { type: "image/png" });

    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", {
      value: { files: [file], getData: () => "", items: [], types: ["Files"] },
    });
    textbox().dispatchEvent(paste);

    expect(onImageFiles).toHaveBeenCalledWith([file]);
    expect(paste.defaultPrevented).toBe(true);
  });

  it("formats pasted Markdown text", async () => {
    const { textbox } = await renderEditor({});

    pasteText(
      textbox(),
      "> **Apps on your PC:** Open **Settings**.\n>\n> - one\n> - two",
    );

    const quote = textbox().querySelector("blockquote");
    expect(quote?.querySelector("b")?.textContent).toBe("Apps on your PC:");
    expect(quote?.querySelectorAll("li")).toHaveLength(2);
    expect(textbox().textContent).not.toContain("**");
  });

  it("formats single-marker emphasis and strikethrough", async () => {
    const { textbox } = await renderEditor({});

    pasteText(textbox(), "An *important* and ~~removed~~ note");

    expect(textbox().querySelector("i, em")?.textContent).toBe("important");
    expect(textbox().querySelector("s, del")?.textContent).toBe("removed");
  });

  it("hands a pasted image to the app even with Markdown text alongside", async () => {
    const onImageFiles = vi.fn();
    const { textbox } = await renderEditor({ onImageFiles });
    const file = new File(["x"], "photo.png", { type: "image/png" });

    pasteText(textbox(), "**caption**", [file]);

    expect(onImageFiles).toHaveBeenCalledWith([file]);
    expect(textbox().querySelector("b")).toBeNull();
  });

  it("keeps Markdown literal when pasting without formatting", async () => {
    const { textbox } = await renderEditor({});

    fireEvent.keyDown(textbox(), { key: "Shift", shiftKey: true });
    pasteText(textbox(), "**bold**");

    expect(textbox().querySelector("b")).toBeNull();
    expect(textbox().textContent).toContain("**bold**");
  });
});

function pasteText(target: HTMLElement, text: string, files: File[] = []) {
  const paste = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(paste, "clipboardData", {
    value: {
      files,
      getData: (type: string) => (type === "text/plain" ? text : ""),
      types: ["text/plain"],
    },
  });
  act(() => {
    target.dispatchEvent(paste);
  });
}

async function renderEditor(props: Partial<EmailEditorProps>) {
  const ref = createRef<EmailEditorHandle>();
  const onStateChange = vi.fn();
  render(
    <EmailEditor
      initialHtml=""
      onStateChange={onStateChange}
      ref={ref}
      {...props}
    />,
  );
  // The Squire engine is loaded lazily, and fills the textbox only once it
  // attaches, which is when it makes the root editable.
  const root = await screen.findByRole("textbox", { name: "Email message" });
  await waitFor(() =>
    expect(root.getAttribute("contenteditable")).toBe("true"),
  );
  return {
    handle: () => {
      if (!ref.current) throw new Error("Editor handle is not ready");
      return ref.current;
    },
    onStateChange,
    textbox: () => screen.getByRole("textbox", { name: "Email message" }),
  };
}

// Selects from the end of the body through the signature and deletes it, the
// way a user removes a signature they don't want.
async function deleteSignature(textbox: HTMLElement) {
  const signature = textbox.querySelector("[data-smartmail]");
  if (!signature?.previousSibling) throw new Error("No signature to delete");
  const range = document.createRange();
  range.setStart(
    signature.previousSibling,
    signature.previousSibling.childNodes.length,
  );
  range.setEnd(textbox, textbox.childNodes.length);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  fireEvent.keyDown(textbox, { key: "Backspace" });
  // Squire reports the edit asynchronously.
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: /signature/u })).toBeNull(),
  );
}
