"use client";

import React, { useState, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import dynamic from "next/dynamic";
import { useFetch } from "@/hooks/useFetch";
import { useSession } from "next-auth/react";
import { Button, Spinner, toast } from "@/components/ui";
import { copyText } from "@/lib/clipboard";
import { FIELD_FOCUS } from "./fieldStyles";

// qrcode.react is only needed once a share was successfully created, so load
// it on demand instead of bundling it with the share forms.
const QRCodeSVG = dynamic(() => import("qrcode.react").then((m) => m.QRCodeSVG), {
  ssr: false,
  loading: () => (
    <div
      className="bg-[var(--surface)] rounded animate-pulse"
      style={{ width: "100%", height: "100%" }}
    />
  ),
});

interface ShareSuccessProps {
  url: string;
  slug: string;
  /** i18n prefix for translation keys (e.g. "linkshare", "fileshare") */
  translationPrefix: string;
  /** One-line recap of the options of the created share (expiration, views, password) */
  summary?: string;
  /** When provided, shows a button that dismisses this panel to start a new share */
  onNewShare?: () => void;
  /** End-to-end encrypted share: the key is in the URL fragment and stored nowhere else */
  e2e?: boolean;
}

function isValidEmail(email: string): boolean {
  if (email.length > 254) return false;
  const atIndex = email.indexOf("@");
  if (atIndex <= 0 || atIndex !== email.lastIndexOf("@")) return false;
  const domain = email.slice(atIndex + 1);
  return (
    domain.length > 0 && domain.includes(".") && !domain.startsWith(".") && !domain.endsWith(".")
  );
}

function parseRecipients(raw: string): string[] {
  return raw
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

const ShareSuccess: React.FC<ShareSuccessProps> = ({
  url,
  slug,
  translationPrefix,
  summary,
  onNewShare,
  e2e = false,
}) => {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const [qrSize, setQrSize] = useState<number>(150);
  const [recipientsRaw, setRecipientsRaw] = useState("");
  const [emailStatus, setEmailStatus] = useState<"idle" | "sending" | "success" | "error">("idle");
  const [emailError, setEmailError] = useState("");

  const { data: settingsData } = useFetch<{ settings: { emailEnabled: boolean } }>("/api/settings");
  const { data: session } = useSession();
  const emailEnabled = !!settingsData?.settings?.emailEnabled;
  const isAuthenticated = !!session?.user?.id;

  const copiedTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rootRef = useRef<HTMLOutputElement>(null);

  // The panel renders below a long form: bring it into view instead of leaving it off screen
  useEffect(() => {
    rootRef.current?.scrollIntoView?.({ block: "nearest" });
  }, []);

  useEffect(() => {
    return () => {
      if (copiedTimeoutRef.current) clearTimeout(copiedTimeoutRef.current);
    };
  }, []);

  const copyToClipboard = async (text: string) => {
    if (!(await copyText(text))) {
      toast.error(t("common.copy_failed"));
      return;
    }
    setCopied(true);
    if (copiedTimeoutRef.current) clearTimeout(copiedTimeoutRef.current);
    copiedTimeoutRef.current = setTimeout(() => setCopied(false), 2000);
  };

  useEffect(() => {
    const update = () => {
      try {
        const w = window.innerWidth;
        if (w < 480) setQrSize(110);
        else if (w < 640) setQrSize(140);
        else if (w < 1024) setQrSize(160);
        else setQrSize(200);
      } catch {
        setQrSize(150);
      }
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  const handleSendEmail = async () => {
    setEmailError("");
    const recipients = parseRecipients(recipientsRaw);
    const invalid = recipients.length === 0 || recipients.some((r) => !isValidEmail(r));
    if (invalid) {
      setEmailError(
        t("share_email.error_invalid", "Please enter at least one valid email address.")
      );
      return;
    }

    setEmailStatus("sending");
    try {
      const res = await fetch("/api/shares/send-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slug, recipients }),
      });
      if (res.ok) {
        setEmailStatus("success");
        setRecipientsRaw("");
      } else {
        setEmailStatus("error");
        setEmailError(t("share_email.error_send", "Failed to send email. Please try again."));
      }
    } catch {
      setEmailStatus("error");
      setEmailError(t("share_email.error_send", "Failed to send email. Please try again."));
    }
  };

  return (
    <output
      ref={rootRef}
      className="block mt-6 bg-[var(--surface)] border border-[var(--success)] rounded-[var(--radius)] p-4 animate-fade-in"
    >
      <div className="flex-1 min-w-0">
        <h4 className="text-sm font-medium text-[var(--success-text)] mb-2 flex items-center gap-2">
          <svg
            aria-hidden="true"
            className="w-4 h-4 flex-shrink-0"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"
            />
          </svg>
          {t(`${translationPrefix}.success_title`, "Share created successfully!")}
        </h4>
        <div className="bg-[var(--surface-hover)] border border-[var(--border)] rounded-[var(--radius)] p-3 flex flex-col sm:flex-row sm:items-start gap-3">
          <div className="flex-1 min-w-0">
            <a
              href={url}
              target="_blank"
              rel="noreferrer"
              className="text-sm text-[var(--primary)] hover:text-[var(--primary-hover)] underline break-all"
            >
              {url}
            </a>
            <p aria-live="polite" className="text-xs text-[var(--success-text)] mt-2 empty:hidden">
              {copied ? t(`${translationPrefix}.copied`, "Copied to clipboard") : ""}
            </p>
          </div>
          <div className="flex-shrink-0 flex items-start gap-2">
            <Button
              type="button"
              variant="ghost"
              onClick={() => copyToClipboard(url)}
              aria-label={t(`${translationPrefix}.copy_title`, "Copy link")}
              title={t(`${translationPrefix}.copy_title`, "Copy link")}
              className="min-h-11 min-w-11 p-2"
            >
              {copied ? (
                <svg
                  aria-hidden="true"
                  className="w-4 h-4 text-[var(--success-text)]"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M5 13l4 4L19 7"
                  />
                </svg>
              ) : (
                <svg
                  aria-hidden="true"
                  className="w-4 h-4"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"
                  />
                </svg>
              )}
            </Button>
          </div>
        </div>
        {summary && <p className="mt-2 text-xs text-[var(--foreground-muted)]">{summary}</p>}

        {e2e && (
          <p className="mt-3 text-xs text-[var(--warning-text)] leading-relaxed">
            {t(
              "e2e.success_notice",
              "End-to-end encrypted. The key is the part after # in this link and is stored nowhere else. Copy the whole link now: if you lose it, the share cannot be opened."
            )}
          </p>
        )}

        {/* Email sending section — only shown when SMTP is enabled, user is logged in, and slug is
            available. Not for end-to-end encrypted shares: the key must not go through the server */}
        {emailEnabled && isAuthenticated && !!slug && !e2e && (
          <div className="mt-4 bg-[var(--surface-hover)] border border-[var(--border)] rounded-[var(--radius)] p-3">
            <p className="text-sm font-medium text-[var(--foreground)] mb-2">
              {t("share_email.section_title", "Send by email")}
            </p>
            <label htmlFor="share-email-recipients" className="sr-only">
              {t("share_email.recipients_label", "Recipients (comma-separated)")}
            </label>
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                id="share-email-recipients"
                type="text"
                value={recipientsRaw}
                onChange={(e) => {
                  setRecipientsRaw(e.target.value);
                  if (emailStatus !== "idle") setEmailStatus("idle");
                  setEmailError("");
                }}
                placeholder={t(
                  "share_email.recipients_placeholder",
                  "alice@example.com, bob@example.com"
                )}
                className={`flex-1 min-w-0 px-3 py-2 text-sm border border-[var(--border)] bg-[var(--input)] text-[var(--foreground)] placeholder:text-[var(--foreground-subtle)] rounded-[var(--radius)] transition-colors duration-100 ${FIELD_FOCUS}`}
                disabled={emailStatus === "sending"}
              />
              <Button
                type="button"
                onClick={handleSendEmail}
                disabled={emailStatus === "sending" || !recipientsRaw.trim()}
                className="w-full sm:w-auto min-h-11 gap-2"
              >
                {emailStatus === "sending" ? (
                  <>
                    <Spinner size="sm" className="text-current" />
                    {t("share_email.sending", "Sending...")}
                  </>
                ) : (
                  <>
                    <svg
                      aria-hidden="true"
                      className="h-4 w-4"
                      fill="none"
                      stroke="currentColor"
                      viewBox="0 0 24 24"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"
                      />
                    </svg>
                    {t("share_email.send_button", "Send")}
                  </>
                )}
              </Button>
            </div>
            {emailError && (
              <p role="alert" className="mt-2 text-xs text-[var(--destructive-text)]">
                {emailError}
              </p>
            )}
            {emailStatus === "success" && (
              <p role="status" className="mt-2 text-xs text-[var(--success-text)]">
                {t("share_email.success", "Email sent successfully!")}
              </p>
            )}
          </div>
        )}

        <div className="mt-4 flex justify-center">
          <div className="flex flex-col items-center bg-[var(--surface-hover)] p-4 rounded-[var(--radius)] border border-[var(--border)]">
            <p className="text-sm text-[var(--foreground-muted)] mb-2 text-center">
              {t(`${translationPrefix}.qr_info`, "Scan this QR code to access the share")}
            </p>
            <div className="bg-white rounded p-2" style={{ width: qrSize, height: qrSize }}>
              <QRCodeSVG value={url} size={qrSize - 16} className="block" />
            </div>
          </div>
        </div>
        {onNewShare && (
          <Button type="button" variant="secondary" onClick={onNewShare} className="mt-4 w-full">
            {t("shareform.new_share", "New share")}
          </Button>
        )}
      </div>
    </output>
  );
};

export default ShareSuccess;
