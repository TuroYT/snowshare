"use client";

import { SessionProvider } from "next-auth/react";
import { I18nextProvider } from "react-i18next";
import i18n, { supportedLngs } from "@/i18n/client";
import { useEffect } from "react";

/**
 * Switches to the stored or browser language once the page has hydrated (the server renders
 * the default language). Render it inside the same Suspense boundary as the page, after it:
 * its effect then runs only when the page itself is hydrated. An effect higher up runs as soon
 * as the outer shell hydrates, changes the language while the page is still server HTML, and
 * React reports a hydration mismatch (error #418).
 */
export function LanguageSync() {
  useEffect(() => {
    const stored =
      localStorage.getItem("i18nextLng") || localStorage.getItem("i18next") || navigator.language;
    const lang = (supportedLngs as readonly string[]).find((l) => stored?.startsWith(l));
    if (lang && lang !== i18n.language) {
      i18n.changeLanguage(lang);
    }
  }, []);

  return null;
}

export default function NextAuthProvider({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <SessionProvider>
      <I18nextProvider i18n={i18n}>{children}</I18nextProvider>
    </SessionProvider>
  );
}
