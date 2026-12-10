import React from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import ProfileInfo from "@/components/profile/ProfileInfo";

jest.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, def?: unknown) => (typeof def === "string" ? def : key),
  }),
}));
jest.mock("next-auth/react", () => ({ signOut: jest.fn() }));
jest.mock("@/lib/client/reopen-session", () => ({ reopenSession: jest.fn() }));
jest.mock("@/components/ui/Toast", () => ({ toast: { error: jest.fn(), success: jest.fn() } }));

describe("ProfileInfo data export", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("revokes the blob URL only after the download had time to start", async () => {
    const create = jest.fn(() => "blob:export");
    const revoke = jest.fn();
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    const click = jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      blob: async () => new Blob(["{}"]),
      headers: { get: () => null },
    }) as unknown as typeof fetch;
    const user = userEvent.setup();

    render(
      <ProfileInfo
        user={{ id: "u", email: "a@b.co", createdAt: new Date().toISOString() }}
        onUpdate={() => {}}
      />
    );
    await user.click(screen.getByRole("button", { name: /export/i }));

    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(revoke).not.toHaveBeenCalled();
    await waitFor(() => expect(revoke).toHaveBeenCalledWith("blob:export"), { timeout: 3000 });
    click.mockRestore();
    await act(async () => {});
  });
});
