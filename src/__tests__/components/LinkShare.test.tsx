import React from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import LinkShare from "@/components/LinkShare";

jest.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, def?: unknown) => (typeof def === "string" ? def : key),
    i18n: { language: "en", exists: () => false },
  }),
}));
jest.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ isAuthenticated: false, isLoading: false }),
}));
jest.mock("@/hooks/useShareSettings", () => ({
  useShareSettings: () => ({
    allowAnonFileShare: true,
    allowAnonLinkShare: true,
    allowAnonPasteShare: true,
    anoMaxUploadBytes: 1024,
    authMaxUploadBytes: 1024,
    defaultExpirationDays: 7,
    useGiBForAnon: false,
    useGiBForAuth: false,
    loading: false,
  }),
}));
jest.mock("@/hooks/useFetch", () => ({
  useFetch: () => ({ data: null, loading: false, error: null }),
}));
jest.mock("next-auth/react", () => ({
  useSession: () => ({ data: null, status: "unauthenticated" }),
}));
jest.mock("next/dynamic", () => () => () => null);

describe("LinkShare URL validation", () => {
  let fetchMock: jest.Mock;
  beforeEach(() => {
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  const urlInput = () => screen.getByPlaceholderText("https://example.com/my-page");

  it.each(["javascript:alert(1)", "data:text/html,x", "ftp://a.co/file"])(
    "flags %s as invalid and never sends it",
    async (value) => {
      const user = userEvent.setup();
      render(<LinkShare />);

      await user.type(urlInput(), value);

      expect(screen.getByText("Invalid URL format")).toBeInTheDocument();
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it("accepts an https URL without an error", async () => {
    const user = userEvent.setup();
    render(<LinkShare />);

    await user.type(urlInput(), "https://example.com/page");

    expect(screen.queryByText("Invalid URL format")).not.toBeInTheDocument();
  });
});
