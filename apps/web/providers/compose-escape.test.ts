// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { WRITE_WITH_AI_ATTRIBUTE } from "@/app/(app)/[emailAccountId]/compose/write-with-ai-attribute";
import { COMPOSE_INNER_ESCAPE_OWNERS } from "./compose-escape";

describe("COMPOSE_INNER_ESCAPE_OWNERS", () => {
  it("keeps the compose window open for Escape inside Write with AI or the link dialog", () => {
    document.body.innerHTML = `
      <div role="dialog">
        <div ${WRITE_WITH_AI_ATTRIBUTE}><input id="ai" /></div>
        <div data-email-editor-link-dialog><input id="link" /></div>
        <input id="subject" />
      </div>`;
    const closest = (id: string) =>
      document.getElementById(id)?.closest(COMPOSE_INNER_ESCAPE_OWNERS);
    expect(closest("ai")).not.toBeNull();
    expect(closest("link")).not.toBeNull();
    expect(closest("subject")).toBeNull();
  });
});
