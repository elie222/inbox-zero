/** @vitest-environment jsdom */

import React, { createRef } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { React?: typeof React }).React = React;

const getSmartSendTimeAction = vi.hoisted(() => vi.fn());
vi.mock("@/utils/actions/smart-send", () => ({ getSmartSendTimeAction }));

import { DeliveryOptions, type DeliveryOptionsHandle } from "./DeliveryOptions";

const SMART_SEND_AT = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);

function renderPicker(
  overrides: Partial<React.ComponentProps<typeof DeliveryOptions>> = {},
) {
  const ref = createRef<DeliveryOptionsHandle>();
  const props = {
    sendAt: "",
    remindAt: "",
    disabled: false,
    onSendAtChange: vi.fn(),
    onRemindAtChange: vi.fn(),
    shortcutOwnerId: "owner",
    emailAccountId: "acc-1",
    recipients: ["Client <client@example.com>"],
    canCancelOnReply: true,
    cancelOnReply: false,
    onCancelOnReplyChange: vi.fn(),
    ...overrides,
  };
  render(<DeliveryOptions ref={ref} {...props} />);
  act(() => ref.current?.open("sendLater"));
  return props;
}

beforeEach(() => {
  getSmartSendTimeAction.mockResolvedValue({
    data: {
      sendAt: SMART_SEND_AT.toISOString(),
      source: "history",
      hour: 10,
      samples: 8,
      peakSamples: 4,
      recipientCount: 1,
    },
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Send later picker", () => {
  it("shows the Smart Send time with its reason, asked for once", async () => {
    renderPicker();
    expect(
      await screen.findByText(
        "They usually reply between 10:00 and 11:00 on weekdays (4 of 8 replies).",
      ),
    ).toBeTruthy();
    expect(getSmartSendTimeAction).toHaveBeenCalledTimes(1);
    expect(getSmartSendTimeAction).toHaveBeenCalledWith(
      "acc-1",
      expect.objectContaining({ recipients: ["Client <client@example.com>"] }),
    );
  });

  it("picks the Smart Send time with S and keeps the key from the mail screen", async () => {
    const props = renderPicker();
    await screen.findByText(/They usually reply/);
    const outside = vi.fn();
    document.addEventListener("keydown", outside);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "s" });
    document.removeEventListener("keydown", outside);
    expect(props.onSendAtChange).toHaveBeenCalledWith(
      SMART_SEND_AT.toISOString(),
    );
    expect(outside).not.toHaveBeenCalled();
  });

  it("flips Cancel if they reply first with C or a click", async () => {
    const props = renderPicker();
    await waitFor(() => expect(getSmartSendTimeAction).toHaveBeenCalled());
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "c" });
    expect(props.onCancelOnReplyChange).toHaveBeenCalledWith(true);
    fireEvent.click(
      screen.getByRole("switch", { name: /Cancel if they reply first/ }),
    );
    expect(props.onCancelOnReplyChange).toHaveBeenCalledTimes(2);
  });

  it("hides Cancel if they reply first on a new email", async () => {
    renderPicker({ canCancelOnReply: false });
    await waitFor(() => expect(getSmartSendTimeAction).toHaveBeenCalled());
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("shows the server's reason when Smart Send is refused", async () => {
    getSmartSendTimeAction.mockResolvedValue({
      serverError: "Add a recipient to get a Smart Send time.",
    });
    renderPicker();
    expect(
      await screen.findByText("Add a recipient to get a Smart Send time."),
    ).toBeTruthy();
  });
});
