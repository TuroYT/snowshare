"use client";

import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { isE2eSupported } from "@/lib/client/e2e-crypto";

interface E2eToggleProps {
  enabled: boolean;
  setEnabled: (value: boolean) => void;
  /** What is encrypted, shown under the label ("paste" or "file") */
  kind: "paste" | "file";
}

/**
 * Switch for end-to-end encryption. Hidden where the browser cannot encrypt (Web Crypto only
 * exists on HTTPS or localhost), so plain-HTTP installs keep the regular form.
 */
const E2eToggle: React.FC<E2eToggleProps> = ({ enabled, setEnabled, kind }) => {
  const { t } = useTranslation();
  // Checked after mount: the server render cannot know what the browser supports
  const [supported, setSupported] = useState(false);

  useEffect(() => {
    setSupported(isE2eSupported());
  }, []);

  if (!supported) return null;

  const label = t("e2e.toggle_label", "End-to-end encryption");

  return (
    <div className="space-y-2">
      <label className="flex items-center gap-4 cursor-pointer">
        <div className="relative flex-shrink-0">
          <input
            type="checkbox"
            role="switch"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
            aria-label={label}
            className="peer sr-only"
          />
          <div
            className={`relative w-9 h-5 rounded-full transition-colors duration-200 peer-focus-visible:ring-2 peer-focus-visible:ring-[var(--primary)] peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-[var(--surface)] ${enabled ? "bg-[var(--primary)]" : "bg-[var(--border-hover)]"}`}
          >
            <span
              className={`absolute top-0.5 left-0.5 w-4 h-4 bg-white rounded-full shadow-sm transition-transform duration-200 ${enabled ? "translate-x-4" : ""}`}
            />
          </div>
        </div>
        <div className="flex-1 min-w-0">
          <div className="text-sm font-semibold text-[var(--foreground)] mb-1">{label}</div>
          <div className="text-xs text-[var(--foreground-muted)] leading-relaxed">
            {kind === "paste"
              ? t(
                  "e2e.toggle_desc_paste",
                  "The text is encrypted in your browser. The server cannot read it."
                )
              : t(
                  "e2e.toggle_desc_file",
                  "Files, names and note are encrypted in your browser. The server cannot read them."
                )}
          </div>
        </div>
      </label>
      {enabled && (
        <p className="text-xs text-[var(--warning-text)] leading-relaxed">
          {t(
            "e2e.toggle_warning",
            "The key is only in the link. Keep the full link: without it, nobody can open the share, not even you."
          )}
        </p>
      )}
    </div>
  );
};

export default E2eToggle;
