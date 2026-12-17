"use client";

import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { resolveDefaultLocale } from "@/i18n/locale-utils";
import en from "./locales/en.json";
import fr from "./locales/fr.json";
import es from "./locales/es.json";
import de from "./locales/de.json";
import pl from "./locales/pl.json";
import nl from "./locales/nl.json";
import it from "./locales/it.json";

export const languages = [
  { code: "fr", label: "🇫🇷 FR" },
  { code: "en", label: "🇬🇧 EN" },
  { code: "es", label: "🇪🇸 ES" },
  { code: "de", label: "🇩🇪 DE" },
  { code: "pl", label: "🇵🇱 PL" },
  { code: "nl", label: "🇳🇱 NL" },
  { code: "it", label: "🇮🇹 IT" },
] as const;

const translationResources = {
  en,
  fr,
  es,
  de,
  pl,
  nl,
  it,
};

const resources = Object.fromEntries(
  languages.map((lang) => [
    lang.code,
    { translation: translationResources[lang.code as keyof typeof translationResources] },
  ])
);

export const supportedLngs = languages.map((lang) => lang.code);

const defaultLocale = resolveDefaultLocale(supportedLngs);

// Initialize with a fixed language so SSR and the initial client render match.
// Language detection runs client-side after hydration (see LanguageSync in NextAuthProvider).
i18n.use(initReactI18next).init({
  resources,
  lng: defaultLocale,
  fallbackLng: defaultLocale,
  supportedLngs,
  interpolation: { escapeValue: false },
});

// Keep <html lang> in sync with the active language (accessibility, spell checking)
if (typeof document !== "undefined") {
  i18n.on("languageChanged", (lng) => {
    document.documentElement.lang = lng;
  });
}

export default i18n;
