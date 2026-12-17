"use client";

import { useState, useEffect, useRef } from "react";
import { useParams } from "next/navigation";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import Footer from "@/components/Footer";
import ShareUnavailable from "@/components/shareComponents/ShareUnavailable";
import { formatBytes } from "@/lib/formatSize";
import FilePreviewModal, { isPreviewable } from "@/components/filePreview/FilePreviewModal";
import ShareViewSkeleton from "@/components/shareComponents/ShareViewSkeleton";
import { Button, Badge, Input, Alert } from "@/components/ui";
import {
  decryptJson,
  decryptStream,
  E2eDecryptError,
  importE2eKey,
  readKeyFromLocation,
} from "@/lib/client/e2e-crypto";
import type { E2eFileMeta, E2eShareMeta } from "@/lib/client/e2e-share";
import {
  canSaveDownload,
  DownloadCancelledError,
  DownloadTooLargeError,
  saveStream,
} from "@/lib/client/stream-download";
import { createZipStream } from "@/lib/client/zip-stream";

interface FileListItem {
  name: string;
  path: string;
  size: number;
  /** E2E: encrypted name, path and type (as sent by the server) */
  e2eMeta?: string | null;
  /** E2E: neutral path of the file on the server, used in its download URL */
  serverPath?: string;
  /** E2E: size of the encrypted file on the server */
  encryptedSize?: number;
  /** E2E: MIME type from the encrypted metadata */
  mimeType?: string;
  /** E2E: header of the file's ciphertext, recorded in its metadata */
  header?: string;
}

interface FileInfo {
  filename: string;
  fileSize?: number;
  requiresPassword: boolean;
  isBulk?: boolean;
  fileCount?: number;
  files?: FileListItem[];
  note?: string | null;
  /** Signed token replacing the password in per-file URLs (bulk shares) */
  accessToken?: string;
  /** End-to-end encrypted share: names, note and content are decrypted in this page */
  e2e?: boolean;
  e2eMeta?: string | null;
  /** E2E single file: size of the encrypted file on the server */
  encryptedSize?: number;
  /** E2E single file: MIME type and ciphertext header from the encrypted metadata */
  mimeType?: string;
  header?: string;
}

/** Above this size a decrypted preview would take too much memory: download instead. */
const E2E_PREVIEW_MAX_BYTES = 200 * 1024 * 1024;

/** An error whose message is already translated and can be shown as is. */
class ShownError extends Error {}

/** Checks the fields every file metadata must carry (it is authenticated, so only a bug lacks them). */
function checkFileMeta(meta: E2eFileMeta | undefined): E2eFileMeta {
  if (
    !meta ||
    typeof meta.n !== "string" ||
    typeof meta.s !== "number" ||
    typeof meta.h !== "string"
  ) {
    throw new E2eDecryptError("Invalid file metadata");
  }
  return meta;
}

function baseName(path: string): string {
  return path.split("/").pop() || path;
}

/**
 * Decrypts the names, note and sizes of an end-to-end encrypted share with the key from the
 * link. Throws when the key is missing or wrong.
 */
async function openE2eInfo(info: FileInfo, key: CryptoKey): Promise<FileInfo> {
  const shareMeta: E2eShareMeta = info.e2eMeta
    ? await decryptJson<E2eShareMeta>(key, info.e2eMeta)
    : { note: null };
  if (!info.isBulk) {
    const file = checkFileMeta(shareMeta.file);
    return {
      ...info,
      filename: file.n || "file",
      fileSize: file.s,
      encryptedSize: info.fileSize,
      mimeType: file.m,
      header: file.h,
      note: shareMeta.note,
    };
  }
  const files = await Promise.all(
    (info.files ?? []).map(async (file) => {
      if (!file.e2eMeta) throw new E2eDecryptError("Missing file metadata");
      const meta = checkFileMeta(await decryptJson<E2eFileMeta>(key, file.e2eMeta));
      const path = meta.p || meta.n;
      return {
        name: baseName(meta.n || path),
        path,
        size: meta.s,
        serverPath: file.path,
        encryptedSize: file.size,
        mimeType: meta.m,
        header: meta.h,
      };
    })
  );
  return {
    ...info,
    files,
    fileSize: files.reduce((sum, f) => sum + f.size, 0),
    note: shareMeta.note,
  };
}

function FilePasswordGate({
  onSubmit,
  password,
  setPassword,
  loading,
  error,
  t,
}: Readonly<{
  onSubmit: (e: React.FormEvent) => void;
  password: string;
  setPassword: (v: string) => void;
  loading: boolean;
  error: string;
  t: TFunction;
}>) {
  return (
    <form
      onSubmit={onSubmit}
      className="bg-[var(--surface)] border border-[var(--border)] rounded-[var(--radius-lg)] p-6 space-y-4"
    >
      <p className="text-sm text-[var(--foreground-muted)]">
        {t("file_download.password_protected")}
      </p>
      <Input
        type="password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        placeholder={t("file_download.password_placeholder")}
        aria-label={t("file_download.password_placeholder")}
        autoComplete="current-password"
        autoFocus
        error={error || undefined}
      />
      <Button type="submit" isLoading={loading} className="w-full">
        {t("file_download.verify_password")}
      </Button>
    </form>
  );
}

function BulkFileList({
  files,
  formatFileSize,
  onFileClick,
  onFileDownload,
  t,
}: Readonly<{
  files: FileListItem[];
  formatFileSize: (bytes?: number) => string;
  onFileClick: (f: FileListItem) => void;
  onFileDownload: (f: FileListItem) => void;
  t: TFunction;
}>) {
  return (
    <ul
      className="divide-y divide-[var(--border)]"
      aria-label={t("file_download.files_list_aria", "Files in this share, {{count}} items", {
        count: files.length,
      })}
    >
      {files.map((f) => (
        <li
          key={f.path}
          className="flex items-center justify-between py-1 gap-4 hover:bg-[var(--surface-hover)] -mx-2 px-2 rounded-[var(--radius)] transition-colors duration-100"
        >
          <button
            type="button"
            className="min-w-0 flex-1 text-left cursor-pointer py-1.5"
            aria-label={`${f.path}, ${formatFileSize(f.size)}`}
            onClick={() => onFileClick(f)}
          >
            <span className="block text-sm text-[var(--foreground)] truncate">{f.name}</span>
            <span className="block text-xs text-[var(--foreground-muted)]">
              {formatFileSize(f.size)}
            </span>
          </button>
          <button
            type="button"
            className="shrink-0 px-2 py-2 -mr-2 text-xs text-[var(--primary)] hover:underline rounded-[var(--radius)]"
            onClick={(e) => {
              e.stopPropagation();
              onFileDownload(f);
            }}
          >
            {t("file_download.download", "Download")}
          </button>
        </li>
      ))}
    </ul>
  );
}

interface DownloadGrant {
  downloadUrl: string;
  isBulk: boolean;
  token: string | null;
  expiresAt: number;
}

// Renew the grant slightly before the server-side token expires
const GRANT_EXPIRY_MARGIN_MS = 60 * 1000;
/** Download tokens live 15 minutes: renew them well before during a long E2E ZIP */
const GRANT_REFRESH_INTERVAL_MS = 5 * 60 * 1000;

function FileShareHeader({
  fileInfo,
  useGiB,
  t,
}: Readonly<{ fileInfo: FileInfo; useGiB: boolean; t: TFunction }>) {
  return (
    <div className="mb-6">
      <div className="flex flex-wrap gap-2 mb-3">
        <Badge variant="muted">{t("file_download.badge", "File")}</Badge>
        {fileInfo.e2e && <Badge variant="muted">{t("e2e.badge", "End-to-end encrypted")}</Badge>}
      </div>
      <h1 className="text-xl font-semibold text-[var(--foreground)] tracking-tight">
        {fileInfo.filename ?? fileInfo.files?.[0]?.name ?? t("loading")}
      </h1>
      {fileInfo.isBulk && fileInfo.fileCount && (
        <p className="text-sm text-[var(--foreground-muted)] mt-1">
          {t("file_download.file_count", "{{count}} files", { count: fileInfo.fileCount })}
        </p>
      )}
      {fileInfo.fileSize && (
        <p className="text-sm text-[var(--foreground-muted)] mt-1">
          {formatBytes(fileInfo.fileSize, useGiB)}
        </p>
      )}
    </div>
  );
}

function DownloadPanel({
  fileInfo,
  error,
  loading,
  formatFileSize,
  onFileClick,
  onFileDownload,
  onPreview,
  onDownload,
  t,
}: Readonly<{
  fileInfo: FileInfo;
  error: string;
  loading: boolean;
  formatFileSize: (bytes?: number) => string;
  onFileClick: (f: FileListItem) => void;
  onFileDownload: (f: FileListItem) => void;
  onPreview: () => void;
  onDownload: () => void;
  t: TFunction;
}>) {
  return (
    <div className="bg-[var(--surface)] border border-[var(--border)] rounded-[var(--radius-lg)] p-6 space-y-4">
      {error && (
        <Alert variant="danger" className="break-words">
          {error}
        </Alert>
      )}

      {/* Note / description */}
      {fileInfo.note && (
        <div className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface-hover)] p-3">
          <p className="text-xs font-medium text-[var(--foreground-muted)] mb-1">
            {t("file_download.note", "Note")}
          </p>
          <p className="text-sm text-[var(--foreground)] whitespace-pre-wrap break-words">
            {fileInfo.note}
          </p>
        </div>
      )}

      {/* Bulk: list of files (each downloadable individually) */}
      {fileInfo.isBulk && fileInfo.files && fileInfo.files.length > 0 && (
        <BulkFileList
          files={fileInfo.files}
          formatFileSize={formatFileSize}
          onFileClick={onFileClick}
          onFileDownload={onFileDownload}
          t={t}
        />
      )}

      {!fileInfo.isBulk && (
        <Button variant="secondary" className="w-full" onClick={onPreview}>
          {t("file_download.preview", "Preview")}
        </Button>
      )}

      <Button onClick={onDownload} isLoading={loading} className="w-full">
        {fileInfo.isBulk
          ? t("file_download.download_all_zip", "Download all as ZIP")
          : t("file_download.download")}
      </Button>

      <p className="text-xs text-[var(--foreground-muted)] text-center">
        {t("file_download.disclaimer")}
      </p>
    </div>
  );
}

export default function FileSharePage() {
  const { t } = useTranslation();
  const downloadGrantRef = useRef<DownloadGrant | null>(null);
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [fileInfo, setFileInfo] = useState<FileInfo | null>(null);
  const [loadingInfo, setLoadingInfo] = useState(true);
  const [useGiB, setUseGiB] = useState(false);
  const [passwordSubmitted, setPasswordSubmitted] = useState(false);
  const [previewFile, setPreviewFile] = useState<{ url: string; name: string } | null>(null);
  // E2E: key from the link fragment, imported once the share turns out to be encrypted
  const e2eKeyRef = useRef<CryptoKey | null>(null);
  const params = useParams();
  const slug = params?.slug as string;

  /**
   * Turns the info returned by the server into what the page shows: for an end-to-end
   * encrypted share, decrypts names and note with the key from the link. Returns an error
   * message instead when that is not possible.
   */
  const openInfo = async (data: FileInfo): Promise<FileInfo | string> => {
    if (!data.e2e) return data;
    const encodedKey = readKeyFromLocation();
    if (!encodedKey) return t("e2e.key_missing");
    try {
      const key = await importE2eKey(encodedKey);
      const opened = await openE2eInfo(data, key);
      e2eKeyRef.current = key;
      return opened;
    } catch (error) {
      console.error("File share decryption failed:", error);
      return t("e2e.key_invalid");
    }
  };

  // Release the object URL of a decrypted preview
  useEffect(() => {
    const url = previewFile?.url;
    return () => {
      if (url?.startsWith("blob:")) URL.revokeObjectURL(url);
    };
  }, [previewFile]);

  // Fetch settings to get unit format preference
  useEffect(() => {
    const fetchSettings = async () => {
      try {
        const [response, sessionResponse] = await Promise.all([
          fetch("/api/settings"),
          fetch("/api/auth/session"),
        ]);
        if (response.ok) {
          const data = await response.json();
          const session = sessionResponse.ok ? await sessionResponse.json() : null;
          setUseGiB(
            session?.user
              ? (data.settings?.useGiBForAuth ?? false)
              : (data.settings?.useGiBForAnon ?? false)
          );
        }
      } catch (err) {
        console.error("Error fetching settings:", err);
        setUseGiB(false);
      }
    };
    fetchSettings();
  }, []);

  // Fetch file info on load
  useEffect(() => {
    const fetchFileInfo = async () => {
      try {
        const response = await fetch(`/f/${slug}/api`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "info" }),
        });

        const data = await response.json();

        if (response.ok) {
          const opened = await openInfo(data);
          if (typeof opened === "string") setError(opened);
          else setFileInfo(opened);
        } else {
          setError(data.error || t("file_download.loading_error"));
        }
      } catch {
        setError(t("file_download.connection_error"));
      } finally {
        setLoadingInfo(false);
      }
    };

    fetchFileInfo();
    // openInfo only depends on t
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug, t]);

  const handlePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!password) {
      setError(t("file_download.password_required"));
      return;
    }

    setLoading(true);
    setError("");

    try {
      const response = await fetch(`/f/${slug}/api`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "info",
          password,
        }),
      });

      const data = await response.json();

      if (response.ok) {
        const opened = await openInfo(data);
        if (typeof opened === "string") {
          setError(opened);
        } else {
          setFileInfo(opened);
          setPasswordSubmitted(true);
        }
      } else {
        setError(data.error || t("file_download.password_incorrect"));
      }
    } catch {
      setError(t("file_download.connection_error"));
    } finally {
      setLoading(false);
    }
  };

  /**
   * Returns a download grant: the server counts one view and issues a short-lived token that
   * unlocks the download, previews and individual bulk files. The grant is reused until it
   * nearly expires, so previewing then downloading costs a single view.
   */
  const getDownloadGrant = async (): Promise<DownloadGrant | null> => {
    const cached = downloadGrantRef.current;
    if (cached && cached.expiresAt - GRANT_EXPIRY_MARGIN_MS > Date.now()) return cached;

    const response = await fetch(`/f/${slug}/api`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "download",
        password: password || undefined,
      }),
    });
    const data = await response.json();
    if (!response.ok || !data.downloadUrl) {
      setError(data.error || t("file_download.download_error"));
      return null;
    }
    const grant: DownloadGrant = {
      downloadUrl: data.downloadUrl,
      isBulk: !!data.isBulk,
      token: data.token ?? null,
      expiresAt: Date.now() + (data.tokenExpiresIn ?? 0) * 1000,
    };
    downloadGrantRef.current = grant;
    return grant;
  };

  /** E2E: renews the current download token without counting another view. */
  const refreshGrant = async () => {
    const grant = downloadGrantRef.current;
    if (!grant?.token) return;
    try {
      const response = await fetch(`/f/${slug}/api`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "refresh", token: grant.token }),
      });
      const data = await response.json();
      if (!response.ok || typeof data.token !== "string") {
        console.error("Download token refresh refused:", data.error ?? response.status);
        return;
      }
      const url = new URL(grant.downloadUrl, window.location.origin);
      url.searchParams.set("token", data.token);
      downloadGrantRef.current = {
        ...grant,
        downloadUrl: `${url.pathname}${url.search}`,
        token: data.token,
        expiresAt: Date.now() + (data.tokenExpiresIn ?? 0) * 1000,
      };
    } catch (error) {
      console.error("Download token refresh failed:", error);
    }
  };

  const triggerBrowserDownload = (url: string, filename: string) => {
    // Let the browser stream the file to disk (no in-memory buffering, native progress)
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  const filePreviewUrl = (file: FileListItem, token: string | null, download: boolean) => {
    const origin = typeof window !== "undefined" ? window.location.origin : "";
    const downloadParam = download ? "&download=1" : "";
    const tokenParam = token ? `&token=${encodeURIComponent(token)}` : "";
    const path = file.serverPath ?? file.path;
    return `${origin}/f/${slug}/file-preview?relativePath=${encodeURIComponent(path)}${downloadParam}${tokenParam}`;
  };

  /** Fetches an encrypted file and returns its decrypted content as a stream. */
  const openDecrypted = async (url: string, file: { encryptedSize?: number; header?: string }) => {
    const key = e2eKeyRef.current;
    if (!key) throw new ShownError(t("e2e.key_missing"));
    const response = await fetch(url);
    if (!response.ok || !response.body) {
      let message = t("file_download.download_error");
      try {
        message = (await response.json()).error || message;
      } catch (parseError) {
        console.error("Encrypted download: non-JSON error body:", parseError);
      }
      throw new ShownError(message);
    }
    return decryptStream(response.body, key, file.encryptedSize ?? 0, file.header);
  };

  /** Message for a failed encrypted download or preview ("" when the user cancelled it). */
  const e2eErrorMessage = (err: unknown) => {
    if (err instanceof DownloadCancelledError) return "";
    if (err instanceof DownloadTooLargeError) return t("e2e.download_too_large");
    if (err instanceof E2eDecryptError) return t("e2e.file_decrypt_error");
    if (err instanceof ShownError) return err.message;
    return t("file_download.download_error");
  };

  /** Downloads and decrypts an E2E share: the file, or every file as a ZIP built here. */
  const downloadE2e = async (grant: DownloadGrant, info: FileInfo) => {
    if (!info.isBulk) {
      const stream = await openDecrypted(grant.downloadUrl, info);
      await saveStream({ filename: info.filename || "download", size: info.fileSize, stream });
      return;
    }
    const files = info.files ?? [];
    // Each file is requested only when the ZIP reaches it, which can be long after the token
    // was issued: keep the token alive for the whole download
    const refreshTimer = setInterval(() => {
      void refreshGrant();
    }, GRANT_REFRESH_INTERVAL_MS);
    try {
      const zip = createZipStream(
        files.map((file) => ({
          name: file.path,
          size: file.size,
          open: () =>
            openDecrypted(
              filePreviewUrl(file, downloadGrantRef.current?.token ?? grant.token, true),
              file
            ),
        }))
      );
      await saveStream({ filename: `${slug}_files.zip`, size: zip.length, stream: zip.stream });
    } finally {
      clearInterval(refreshTimer);
    }
  };

  /** Decrypts a file into memory and opens it in the preview modal. */
  const previewE2e = async (
    url: string,
    file: {
      name: string;
      size?: number;
      encryptedSize?: number;
      mimeType?: string;
      header?: string;
    }
  ) => {
    const stream = await openDecrypted(url, file);
    const blob = await new Response(stream).blob();
    const typed = new Blob([blob], { type: file.mimeType || "application/octet-stream" });
    setPreviewFile({ url: URL.createObjectURL(typed), name: file.name });
  };

  const handleDownload = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();

    if (fileInfo?.requiresPassword && !passwordSubmitted) {
      setError(t("file_download.password_required"));
      return;
    }

    setLoading(true);
    setError("");

    try {
      if (fileInfo?.e2e && !(await canSaveDownload(fileInfo.fileSize ?? 0))) {
        setError(t("e2e.download_too_large"));
        return;
      }
      const grant = await getDownloadGrant();
      if (grant && fileInfo?.e2e) {
        await downloadE2e(grant, fileInfo);
      } else if (grant) {
        triggerBrowserDownload(
          grant.downloadUrl,
          grant.isBulk ? `${slug}_files.zip` : fileInfo?.filename || "download"
        );
      }
    } catch (err) {
      console.error("Download request failed:", err);
      setError(fileInfo?.e2e ? e2eErrorMessage(err) : t("file_download.connection_error"));
    } finally {
      setLoading(false);
    }
  };

  const formatFileSize = (bytes?: number) => {
    if (!bytes) return t("file_download.unknown_size");
    return formatBytes(bytes, useGiB);
  };

  /**
   * E2E previews that end before any download: unsupported types (the modal only says so)
   * and files too large to decrypt in memory. Handled before asking for a download, which
   * can count a view. Returns true when handled.
   */
  const handlePreviewWithoutDownload = (name: string, size?: number) => {
    if (!fileInfo?.e2e) return false;
    if (!isPreviewable(name)) {
      setPreviewFile({ url: "", name });
      return true;
    }
    if ((size ?? 0) > E2E_PREVIEW_MAX_BYTES) {
      setError(t("e2e.preview_too_large"));
      return true;
    }
    return false;
  };

  const handleFileClick = async (file: FileListItem) => {
    setError("");
    if (handlePreviewWithoutDownload(file.name, file.size)) return;
    try {
      const grant = await getDownloadGrant();
      if (!grant) return;
      if (fileInfo?.e2e) {
        await previewE2e(filePreviewUrl(file, grant.token, true), file);
        return;
      }
      // Absolute URL required by reactjs-file-preview
      setPreviewFile({ url: filePreviewUrl(file, grant.token, false), name: file.name });
    } catch (err) {
      console.error("Preview request failed:", err);
      setError(fileInfo?.e2e ? e2eErrorMessage(err) : t("file_download.connection_error"));
    }
  };

  const handleFileDownload = async (file: FileListItem) => {
    setError("");
    try {
      if (fileInfo?.e2e && !(await canSaveDownload(file.size))) {
        setError(t("e2e.download_too_large"));
        return;
      }
      const grant = await getDownloadGrant();
      if (!grant) return;
      if (fileInfo?.e2e) {
        const stream = await openDecrypted(filePreviewUrl(file, grant.token, true), file);
        await saveStream({ filename: file.name, size: file.size, stream });
        return;
      }
      triggerBrowserDownload(filePreviewUrl(file, grant.token, true), file.name);
    } catch (err) {
      console.error("File download request failed:", err);
      setError(fileInfo?.e2e ? e2eErrorMessage(err) : t("file_download.connection_error"));
    }
  };

  const handleSingleFilePreview = async () => {
    setError("");
    if (handlePreviewWithoutDownload(fileInfo?.filename || "file", fileInfo?.fileSize)) return;
    try {
      const grant = await getDownloadGrant();
      if (!grant) return;
      if (fileInfo?.e2e) {
        await previewE2e(grant.downloadUrl, { ...fileInfo, name: fileInfo.filename || "file" });
        return;
      }
      const origin = typeof window !== "undefined" ? window.location.origin : "";
      setPreviewFile({
        url: `${origin}${grant.downloadUrl}`,
        name: fileInfo?.filename || "file",
      });
    } catch (err) {
      console.error("Preview request failed:", err);
      setError(fileInfo?.e2e ? e2eErrorMessage(err) : t("file_download.connection_error"));
    }
  };

  return (
    <div className="min-h-screen flex flex-col bg-[var(--background)]">
      <main className="flex-1 flex items-start justify-center px-4 py-12">
        <div className="w-full max-w-lg">
          {/* Loading state */}
          {loadingInfo && <ShareViewSkeleton bodyHeight={200} />}

          {/* Error state when no file info */}
          {!loadingInfo && !fileInfo && error && <ShareUnavailable message={error} />}

          {/* File header */}
          {fileInfo && <FileShareHeader fileInfo={fileInfo} useGiB={useGiB} t={t} />}

          {/* Password gate */}
          {fileInfo?.requiresPassword && !passwordSubmitted && (
            <FilePasswordGate
              onSubmit={handlePasswordSubmit}
              password={password}
              setPassword={setPassword}
              loading={loading}
              error={error}
              t={t}
            />
          )}

          {/* Download area */}
          {fileInfo && (!fileInfo.requiresPassword || passwordSubmitted) && (
            <DownloadPanel
              fileInfo={fileInfo}
              error={error}
              loading={loading}
              formatFileSize={formatFileSize}
              onFileClick={handleFileClick}
              onFileDownload={handleFileDownload}
              onPreview={handleSingleFilePreview}
              onDownload={() => handleDownload()}
              t={t}
            />
          )}
        </div>
      </main>
      <Footer />

      {/* File preview modal */}
      {previewFile && (
        <FilePreviewModal
          isOpen={!!previewFile}
          onClose={() => setPreviewFile(null)}
          fileUrl={previewFile.url}
          fileName={previewFile.name}
        />
      )}
    </div>
  );
}
