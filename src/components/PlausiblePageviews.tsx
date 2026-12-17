"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";
import { usePlausible } from "next-plausible";

/**
 * Sends Plausible pageviews by hand, without the URL fragment. The automatic
 * tracker sends location.href, and the fragment of an end-to-end encrypted
 * share link is its decryption key: it must never leave the browser.
 */
export default function PlausiblePageviews() {
  const pathname = usePathname();
  const plausible = usePlausible();

  useEffect(() => {
    plausible("pageview", { u: `${location.origin}${location.pathname}${location.search}` });
  }, [pathname, plausible]);

  return null;
}
