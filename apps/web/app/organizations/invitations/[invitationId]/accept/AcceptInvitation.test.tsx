// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleInvitationAction } from "@/utils/actions/organization";
import { AcceptInvitation } from "./AcceptInvitation";

vi.mock("@/utils/actions/organization", () => ({
  handleInvitationAction: vi.fn(),
}));
vi.mock("@/env", () => ({ env: {} }));

describe("AcceptInvitation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(cleanup);

  it("does not join the organization until the user confirms", async () => {
    render(
      <AcceptInvitation
        invitationId="invite-1"
        invitation={{
          organizationName: "Acme",
          inviterEmail: "admin@acme.test",
        }}
      />,
      { reactStrictMode: true },
    );

    expect(await screen.findByText("Join Acme?")).toBeTruthy();
    expect(screen.getByText(/admin@acme\.test invited you/)).toBeTruthy();
    expect(handleInvitationAction).not.toHaveBeenCalled();
  });

  it("accepts the invitation once the user confirms", async () => {
    vi.mocked(handleInvitationAction).mockResolvedValue({
      data: { success: true },
    } as never);

    render(<AcceptInvitation invitationId="invite-1" />, {
      reactStrictMode: true,
    });
    fireEvent.click(screen.getByRole("button", { name: "Join organization" }));

    expect(await screen.findByText("Welcome!")).toBeTruthy();
    expect(handleInvitationAction).toHaveBeenCalledOnce();
    expect(handleInvitationAction).toHaveBeenCalledWith({
      invitationId: "invite-1",
    });
  });

  it("shows the server's reason when the invitation cannot be accepted", async () => {
    vi.mocked(handleInvitationAction).mockResolvedValue({
      serverError: "Invitation has expired",
    } as never);

    render(<AcceptInvitation invitationId="invite-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Join organization" }));

    expect(await screen.findByText("Invitation has expired")).toBeTruthy();
    expect(screen.queryByText("Welcome!")).toBeNull();
  });
});
