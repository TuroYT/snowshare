import React from "react";
import { render, screen } from "@testing-library/react";
import IdentitySection from "@/components/admin/branding/IdentitySection";
import en from "@/i18n/locales/en.json";

// Resolves keys against the real English locale to prove the placeholders are translated
jest.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, def?: string) => {
      const value = key
        .split(".")
        .reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], en);
      return typeof value === "string" ? value : (def ?? key);
    },
  }),
}));

describe("IdentitySection", () => {
  it("renders translated placeholders", () => {
    render(<IdentitySection appName="" appDescription="" onChange={() => {}} />);

    expect(screen.getByPlaceholderText(en.admin.branding.app_name_placeholder)).toBeInTheDocument();
    expect(
      screen.getByPlaceholderText(en.admin.branding.app_description_placeholder)
    ).toBeInTheDocument();
  });

  it("defines both placeholder keys in every locale", async () => {
    for (const lang of ["fr", "es", "de", "nl", "pl"]) {
      const mod = (await import(`@/i18n/locales/${lang}.json`)).default;
      expect(mod.admin.branding.app_name_placeholder).toBeTruthy();
      expect(mod.admin.branding.app_description_placeholder).toBeTruthy();
      expect(mod.fileshare.drop_error).toBeTruthy();
    }
  });
});
