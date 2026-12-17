"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import Prism from "prismjs";
import "prismjs/themes/prism-tomorrow.css";
// Only the grammars used by a prisma `pasteType` enum value are loaded (see
// prisma/schema.prisma): PLAINTEXT, JAVASCRIPT, TYPESCRIPT, PYTHON, JAVA,
// PHP, GO, POWERSHELL, HTML, CSS, SQL, JSON, MARKDOWN. C/C++/Rust/Bash are
// never produced by a share, so their grammars are not bundled.
import "prismjs/components/prism-python";
import "prismjs/components/prism-javascript";
import "prismjs/components/prism-typescript";
import "prismjs/components/prism-json";
import "prismjs/components/prism-markup"; // needed for HTML, and as a dependency of prism-markup-templating
import "prismjs/components/prism-markup-templating"; // dependency of prism-php
import "prismjs/components/prism-java";
import "prismjs/components/prism-go";
import "prismjs/components/prism-markdown";
import "prismjs/components/prism-php";
import "prismjs/components/prism-css";
import "prismjs/components/prism-sql";
import "prismjs/components/prism-powershell";
import { useParams } from "next/navigation";
import ReactMarkdown from "react-markdown";
import { useTranslation } from "react-i18next";
import Footer from "@/components/Footer";
import ShareUnavailable from "@/components/shareComponents/ShareUnavailable";
import ShareViewSkeleton from "@/components/shareComponents/ShareViewSkeleton";
import { Badge, Button, Input, toast } from "@/components/ui";
import { copyText } from "@/lib/clipboard";
import { decryptJson, importE2eKey, readKeyFromLocation } from "@/lib/client/e2e-crypto";
import type { E2ePastePayload } from "@/components/pasteShareComponents/ManageCodeBlock";

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

interface PasteData {
  paste: string;
  language: string;
  /** End-to-end encrypted: `paste` is ciphertext until decrypted with the key from the link */
  e2e?: boolean;
  slug: string;
  createdAt: string;
  expiresAt?: string;
  ownerId?: string;
}

interface ApiResponse {
  success?: boolean;
  data?: PasteData;
  error?: string;
  requiresPassword?: boolean;
  requiresKey?: boolean;
}

type Translate = ReturnType<typeof useTranslation>["t"];

/**
 * Decrypts an end-to-end encrypted paste with the key from the link fragment. Throws a
 * translated message when the key is missing or does not open the content.
 */
async function openPaste(data: PasteData, t: Translate): Promise<PasteData> {
  if (!data.e2e) return data;
  const encodedKey = readKeyFromLocation();
  if (!encodedKey) throw new Error(t("e2e.key_missing"));
  try {
    const key = await importE2eKey(encodedKey);
    const payload = await decryptJson<E2ePastePayload>(key, data.paste);
    if (typeof payload?.t !== "string") throw new Error("Invalid payload");
    return { ...data, paste: payload.t, language: payload.l || "plaintext" };
  } catch (error) {
    console.error("Paste decryption failed:", error);
    throw new Error(t("e2e.key_invalid"), { cause: error });
  }
}

const PasteViewPage = () => {
  const { t } = useTranslation();
  const params = useParams();
  let slug = "";
  if (typeof params?.slug === "string") slug = params.slug;
  else if (Array.isArray(params?.slug)) slug = params.slug[0];
  const [pasteData, setPasteData] = useState<PasteData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [requiresPassword, setRequiresPassword] = useState(false);

  useEffect(() => {
    if (!slug) return;

    const controller = new AbortController();

    const fetchPaste = async () => {
      setLoading(true);
      setError(null);
      setRequiresPassword(false);

      try {
        // Tells the server the link has a key, so it can refuse (without counting a view)
        // an encrypted paste opened from a link that lost it
        const hasKey = readKeyFromLocation() ? "?hasKey=1" : "";
        const res = await fetch(`/p/${slug}/api${hasKey}`, {
          method: "GET",
          headers: {
            "Content-Type": "application/json",
          },
          signal: controller.signal,
        });

        const data: ApiResponse = await res.json();

        if (res.ok && data.success && data.data) {
          try {
            const opened = await openPaste(data.data, t);
            if (!controller.signal.aborted) setPasteData(opened);
          } catch (openError) {
            if (!controller.signal.aborted) {
              setError(openError instanceof Error ? openError.message : t("e2e.key_invalid"));
            }
          }
        } else if (res.status === 403 && data.requiresPassword) {
          setRequiresPassword(true);
          setError(data.error || t("paste_view.password_protected_error"));
        } else {
          setError(data.error || t("paste_view.fetch_error"));
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        console.error("Network error:", err);
        setError(t("paste_view.connection_error"));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };

    fetchPaste();

    return () => {
      controller.abort();
    };
  }, [slug, t]);

  const [copied, setCopied] = useState(false);
  const copiedTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copiedTimeoutRef.current) clearTimeout(copiedTimeoutRef.current);
    };
  }, []);

  const handleCopy = async () => {
    if (!pasteData?.paste) return;
    if (!(await copyText(pasteData.paste))) {
      toast.error(t("common.copy_failed"));
      return;
    }
    setCopied(true);
    if (copiedTimeoutRef.current) clearTimeout(copiedTimeoutRef.current);
    copiedTimeoutRef.current = setTimeout(() => setCopied(false), 1500);
  };

  const handlePasswordSuccess = (data: PasteData) => {
    setPasteData(data);
    setRequiresPassword(false);
    setError(null);
  };

  // Derived during render (not in an effect) so the first paint is already highlighted
  const highlighted = useMemo(() => {
    if (!pasteData?.paste || !pasteData.language) return "";
    let lang = pasteData.language.toLowerCase();
    if (lang === "js") lang = "javascript";
    if (lang === "ts") lang = "typescript";
    if (lang === "c++") lang = "cpp";
    if (lang === "html") lang = "markup";
    if (!Prism.languages[lang]) lang = "plaintext";
    return Prism.highlight(pasteData.paste, Prism.languages[lang], lang);
  }, [pasteData]);

  return (
    <div className="min-h-screen flex flex-col bg-[var(--background)]">
      <main className="flex-1 w-full max-w-4xl mx-auto px-4 py-10">
        {/* Loading state */}
        {loading && <ShareViewSkeleton bodyHeight={280} />}

        {/* Error state (non-password) */}
        {error && !loading && !requiresPassword && (
          <div className="max-w-lg mx-auto">
            <ShareUnavailable message={error} />
          </div>
        )}

        {/* Password gate */}
        {requiresPassword && !loading && (
          <ProtectedForm slug={slug} onSuccess={handlePasswordSuccess} />
        )}

        {/* Content */}
        {pasteData && !loading && (
          <>
            {/* Header */}
            <div className="flex items-start justify-between mb-6 gap-4">
              <div className="min-w-0">
                <div className="flex flex-wrap gap-2 mb-2">
                  <Badge variant="muted">{t("paste_view.title")}</Badge>
                  {pasteData.e2e && (
                    <Badge variant="muted">{t("e2e.badge", "End-to-end encrypted")}</Badge>
                  )}
                </div>
                <h1 className="text-xl font-semibold text-[var(--foreground)] tracking-tight">
                  {t("paste_view.content_title")}
                </h1>
              </div>
              <Button
                variant="secondary"
                size="sm"
                onClick={handleCopy}
                aria-live="polite"
                className="shrink-0"
              >
                {copied ? t("paste_view.copied") : t("paste_view.copy")}
              </Button>
            </div>

            {/* Viewer */}
            <div className="bg-[var(--surface)] border border-[var(--border)] rounded-[var(--radius-lg)] overflow-hidden">
              <div className="p-4">
                {pasteData.language?.toLowerCase() === "markdown" ? (
                  <div
                    className="rounded-[var(--radius)] p-4 text-sm overflow-x-auto prose max-w-none"
                    style={{ background: "var(--input)", color: "var(--foreground)" }}
                  >
                    <ReactMarkdown>{pasteData.paste}</ReactMarkdown>
                  </div>
                ) : (
                  // Content from Prism.js is sanitized via escapeHtml before highlighting
                  <pre
                    className={`!rounded-[var(--radius)] !m-0 !p-4 text-sm overflow-x-auto whitespace-pre-wrap break-words language-${pasteData.language?.toLowerCase()}`}
                    dangerouslySetInnerHTML={{ __html: highlighted || escapeHtml(pasteData.paste) }}
                  />
                )}

                <div className="mt-2 text-xs flex flex-wrap justify-between items-center gap-x-4 gap-y-1 text-[var(--foreground-muted)]">
                  <span>
                    {t("paste_view.language")} : {pasteData.language || t("paste_view.plain_text")}
                  </span>
                  <span>
                    {t("paste_view.created_on")} :{" "}
                    {new Date(pasteData.createdAt).toLocaleDateString()}
                  </span>
                </div>

                {pasteData.expiresAt && (
                  <div className="mt-1 text-xs text-[var(--foreground-muted)]">
                    {t("paste_view.expires_on")} :{" "}
                    {new Date(pasteData.expiresAt).toLocaleDateString()}
                  </div>
                )}
              </div>
            </div>
          </>
        )}
      </main>
      <Footer />
    </div>
  );
};

export default PasteViewPage;

const ProtectedForm: React.FC<{ slug: string; onSuccess: (data: PasteData) => void }> = ({
  slug,
  onSuccess,
}) => {
  const { t } = useTranslation();
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const submit = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setLoading(true);
    setError(null);

    try {
      const res = await fetch(`/p/${slug}/api`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password, hasKey: !!readKeyFromLocation() }),
      });

      const response: ApiResponse = await res.json();

      if (res.ok && response.success && response.data) {
        try {
          onSuccess(await openPaste(response.data, t));
        } catch (openError) {
          setError(openError instanceof Error ? openError.message : t("e2e.key_invalid"));
        }
      } else {
        setError(response.error || t("paste_view.password_incorrect"));
      }
    } catch (err) {
      console.error("Error verifying password:", err);
      setError(t("paste_view.connection_error"));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="w-full max-w-sm mx-auto mt-8">
      <Badge variant="muted" className="mb-4">
        {t("paste_view.title")}
      </Badge>
      <h1 className="text-xl font-semibold text-[var(--foreground)] mb-6 tracking-tight">
        {t("paste_view.protected_title")}
      </h1>
      <form
        onSubmit={submit}
        className="bg-[var(--surface)] border border-[var(--border)] rounded-[var(--radius-lg)] p-6 space-y-4"
      >
        <p className="text-sm text-[var(--foreground-muted)]">
          {t("paste_view.protected_description")}
        </p>
        <Input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          label={t("paste_view.password_label")}
          placeholder={t("paste_view.password_placeholder")}
          error={error || undefined}
          autoComplete="current-password"
          autoFocus
          required
          disabled={loading}
        />
        <Button type="submit" isLoading={loading} disabled={!password} className="w-full">
          {t("paste_view.access_paste")}
        </Button>
      </form>
    </div>
  );
};
