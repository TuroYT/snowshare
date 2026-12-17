"use client";

import React, { useState, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  MAX_ANON_EXPIRY_DAYS,
} from "@/lib/share-constants";
import { useShareForm } from "@/hooks/useShareForm";
import { useTusUpload } from "@/hooks/useTusUpload";
import { formatBytes, convertFromMB } from "@/lib/formatSize";
import type { FileWithPath } from "@/lib/client/file-drop";
import LockedShare from "./shareComponents/LockedShare";
import ExpirationSettings from "./shareComponents/ExpirationSettings";
import PasswordField from "./shareComponents/PasswordField";
import ShareOptions from "./shareComponents/ShareOptions";
import { useShareSummary } from "@/hooks/useShareSummary";
import AdvancedSettings from "./shareComponents/AdvancedSettings";
import ViewLimitSettings from "./shareComponents/ViewLimitSettings";
import ShareSuccess from "./shareComponents/ShareSuccess";
import ShareError from "./shareComponents/ShareError";
import SubmitButton from "./shareComponents/SubmitButton";
import FileDropZone from "./shareComponents/FileDropZone";
import UploadProgress, { type UploadProgressHandle } from "./shareComponents/UploadProgress";
import E2eToggle from "./shareComponents/E2eToggle";
import {
  EncryptedFile,
  encryptedSize,
  encryptJson,
  generateE2eKey,
  withKeyFragment,
  type E2eKey,
} from "@/lib/client/e2e-crypto";
import type { E2eFileMeta, E2eShareMeta } from "@/lib/client/e2e-share";
import { E2E_UPLOAD_META_BUDGET, e2eTextLength } from "@/lib/e2e-format";

const MAX_DAYS_ANON = MAX_ANON_EXPIRY_DAYS;
const MAX_NOTE_LENGTH = 2000;
/** Stands for EncryptedFile.headerId (16 bytes in base64url) when measuring metadata */
const HEADER_ID_PLACEHOLDER = "x".repeat(22);

function encryptedJsonLength(value: unknown): number {
  return e2eTextLength(new TextEncoder().encode(JSON.stringify(value)).length);
}

/**
 * Whether the encrypted note and names of every upload request fit in its headers. Checked
 * before anything is sent, so a long note does not fail halfway through a bulk upload.
 */
function e2eMetadataFits(
  note: string,
  files: { file: File; relativePath: string }[],
  single: boolean
): boolean {
  const fileMeta = (entry: { file: File; relativePath?: string }): E2eFileMeta => ({
    n: entry.file.name,
    ...(entry.relativePath !== undefined ? { p: entry.relativePath } : {}),
    m: entry.file.type || "application/octet-stream",
    s: entry.file.size,
    h: HEADER_ID_PLACEHOLDER,
  });
  const noteOnly: E2eShareMeta = { note: note || null };
  if (single) {
    return (
      encryptedJsonLength({ ...noteOnly, file: fileMeta({ file: files[0].file }) }) <=
      E2E_UPLOAD_META_BUDGET
    );
  }
  const shareLength = encryptedJsonLength(noteOnly);
  return files.every(
    (entry) => shareLength + encryptedJsonLength(fileMeta(entry)) <= E2E_UPLOAD_META_BUDGET
  );
}

interface FileShareProps {
  initialFiles?: File[];
  onInitialFilesConsumed?: () => void;
}

const FileShare: React.FC<FileShareProps> = ({ initialFiles, onInitialFilesConsumed }) => {
  const { t, i18n } = useTranslation();

  const fileInputRef = useRef<HTMLInputElement>(null);
  const dirInputRef = useRef<HTMLInputElement>(null);

  const [files, setFiles] = useState<FileWithPath[]>([]);
  const [note, setNote] = useState("");
  const progressRef = useRef<UploadProgressHandle>(null);
  // Bulk share created by a partly failed upload: a retry adds the remaining files to it (with
  // the same key when it is end-to-end encrypted)
  const bulkShareRef = useRef<{
    shareId: string;
    slug: string;
    added: number;
    e2eKey: E2eKey | null;
  } | null>(null);

  const {
    isAuthenticated,
    shareSettings: {
      allowAnonFileShare,
      anoMaxUploadBytes: maxFileSizeAnon,
      authMaxUploadBytes: maxFileSizeAuth,
      useGiBForAnon,
      useGiBForAuth,
      loading: settingsLoading,
    },
    formRef,
    slug,
    setSlug,
    password,
    setPassword,
    neverExpires,
    setNeverExpires,
    expiresDays,
    setExpiresDays,
    hasViewLimit,
    setHasViewLimit,
    maxViews,
    setMaxViews,
    loading,
    setLoading,
    error,
    setError,
    success,
    setSuccess,
    successSlug,
    setSuccessSlug,
    successSummary,
    setSuccessSummary,
    e2e,
    setE2e,
    successE2e,
    setSuccessE2e,
    clearSuccess,
    computeExpiresAt,
    resetAfterSuccess,
  } = useShareForm({ canSubmit: () => files.length > 0 });

  const { summary, fullSummary } = useShareSummary("fileshare", {
    expiresDays,
    neverExpires,
    hasViewLimit,
    maxViews,
    hasPassword: !!password.trim(),
  });

  const { startUpload } = useTusUpload();

  // Load files pasted from the clipboard (Ctrl+V on the home page)
  useEffect(() => {
    if (initialFiles && initialFiles.length > 0) {
      setFiles(initialFiles.map((file) => ({ file, relativePath: file.name })));
      setError(null);
      onInitialFilesConsumed?.();
    }
  }, [initialFiles, onInitialFilesConsumed, setError]);

  const maxFileSize = isAuthenticated ? maxFileSizeAuth : maxFileSizeAnon;
  const useGiB = isAuthenticated ? useGiBForAuth : useGiBForAnon;

  const formatFileSize = (bytes: number): string => {
    return formatBytes(bytes, useGiB);
  };

  // Encryption adds a few bytes per MiB: limits apply to what is actually stored. A retry
  // joins the existing bulk share and keeps its mode, whatever the switch says now.
  const encrypting = () => (bulkShareRef.current ? !!bulkShareRef.current.e2eKey : e2e);
  const storedSize = (size: number) => (encrypting() ? encryptedSize(size) : size);

  const validateFile = (file: File): string | null => {
    if (storedSize(file.size) > maxFileSize) {
      const maxValue = convertFromMB(Math.round(maxFileSize / (1024 * 1024)), useGiB);
      const unit = useGiB ? "GiB" : "MiB";
      return t("fileshare.file_too_large", "File is too large (max {{max}} {{unit}})", {
        max: maxValue,
        unit,
      });
    }
    return null;
  };

  const totalSize = React.useMemo(() => files.reduce((sum, f) => sum + f.file.size, 0), [files]);

  const errorCodeMap: Record<string, string> = {
    SLUG_ALREADY_TAKEN: t(
      "api.errors.slug_already_taken",
      "This custom URL is already taken. Please choose another one."
    ),
    SLUG_INVALID: t(
      "api.errors.slug_invalid",
      "Invalid slug. It must contain between 3 and 30 alphanumeric characters, dashes or underscores."
    ),
    IP_QUOTA_EXCEEDED: t("fileshare.upload_ip_quota_exceeded", "IP quota exceeded."),
    FILE_TOO_LARGE: t("fileshare.upload_file_too_large", "File size exceeds the allowed limit."),
  };

  const translateErrorCode = (code: string): string => {
    if (errorCodeMap[code]) return errorCodeMap[code];
    // Any other server error code has a generic translation under api.errors.*
    const key = `api.errors.${code.toLowerCase()}`;
    return i18n.exists(key)
      ? t(key, { min: PASSWORD_MIN_LENGTH, max: PASSWORD_MAX_LENGTH, days: MAX_DAYS_ANON })
      : code;
  };

  const shareUrl = (shareSlug: string, key: E2eKey | null) => {
    const url = `${window.location.origin}/f/${shareSlug}`;
    return key ? withKeyFragment(url, key.encoded) : url;
  };

  const finishAndReset = (shareSlug: string | null, key: E2eKey | null) => {
    if (shareSlug) {
      setSuccess(shareUrl(shareSlug, key));
      setSuccessSlug(shareSlug);
      setSuccessSummary(fullSummary);
      setSuccessE2e(!!key);
    }
    setFiles([]);
    setNote("");
    bulkShareRef.current = null;
    resetAfterSuccess();
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
    setLoading(false);
  };

  const buildBaseMetadata = async (
    key: E2eKey | null,
    singleFile: File | null,
    singleEncrypted: EncryptedFile | null
  ) => {
    const baseMetadata: Record<string, string> = {};

    const expiresAt = computeExpiresAt();
    if (expiresAt) baseMetadata.expiresAt = expiresAt;

    if (slug.trim()) baseMetadata.slug = slug.trim();
    if (password.trim()) baseMetadata.password = password.trim();
    if (hasViewLimit) baseMetadata.maxViews = maxViews.toString();

    const trimmedNote = note.trim().slice(0, MAX_NOTE_LENGTH);
    if (key) {
      // The note and the name of a single file travel encrypted; the server sees neither
      const shareMeta: E2eShareMeta = { note: trimmedNote || null };
      if (singleFile && singleEncrypted) {
        shareMeta.file = {
          n: singleFile.name,
          m: singleFile.type || "application/octet-stream",
          s: singleFile.size,
          h: singleEncrypted.headerId,
        };
      }
      baseMetadata.e2e = "1";
      baseMetadata.e2eMeta = await encryptJson(key.key, shareMeta);
    } else if (trimmedNote) {
      baseMetadata.note = trimmedNote;
    }

    return baseMetadata;
  };

  /** Returns the error to show for the current selection, or null when it can be sent. */
  const selectionError = (): string | null => {
    if (files.length === 0) {
      return t("fileshare.file_required", "At least one file is required");
    }
    if (files.length === 1) {
      const fileError = validateFile(files[0].file);
      if (fileError) return fileError;
    }
    const maxTotalMB = (isAuthenticated ? maxFileSizeAuth : maxFileSizeAnon) / (1024 * 1024);
    if (files.reduce((sum, f) => sum + storedSize(f.file.size), 0) > maxTotalMB * 1024 * 1024) {
      return t(
        "fileshare.total_size_too_large",
        "Total size exceeds limit (max {{max}} {{unit}})",
        {
          max: convertFromMB(maxTotalMB, useGiB),
          unit: useGiB ? "GiB" : "MiB",
        }
      );
    }
    return null;
  };

  /** A retry joins the existing bulk share, encrypted or not like its first files. */
  const resolveE2eKey = async (): Promise<E2eKey | null> => {
    if (bulkShareRef.current) return bulkShareRef.current.e2eKey;
    return e2e ? generateE2eKey() : null;
  };

  const uploadSingleFile = async (
    key: E2eKey | null,
    baseMetadata: Record<string, string>,
    encrypted: EncryptedFile | null,
    networkErrorMessage: string
  ) => {
    const file = files[0].file;
    // End-to-end: the server only sees a neutral name and type
    const metadata = {
      ...baseMetadata,
      filename: key ? "file.bin" : file.name,
      filetype: key ? "application/octet-stream" : file.type || "application/octet-stream",
      isBulk: "false",
    };
    let shareSlug: string | null = null;

    await startUpload({
      file,
      metadata,
      encrypted: encrypted ?? undefined,
      translateErrorCode,
      networkErrorMessage,
      onProgress: (bytesUploaded, bytesTotal) => {
        const total = bytesTotal || file.size;
        if (total > 0) {
          progressRef.current?.setProgress(Math.round((bytesUploaded / total) * 100));
        }
      },
      onAfterResponse: (headers) => {
        if (headers.shareSlug) shareSlug = headers.shareSlug;
      },
      onSuccess: () => {
        if (!shareSlug) {
          setError(networkErrorMessage);
          setLoading(false);
          return;
        }
        finishAndReset(shareSlug, key);
      },
      onError: (message) => {
        setError(message);
        setLoading(false);
      },
    });
  };

  /** Tus metadata of one file of a bulk share; an end-to-end share gets neutral names. */
  const buildBulkFileMetadata = async (
    fileWithPath: FileWithPath,
    position: { index: number; alreadyAdded: number },
    key: E2eKey | null,
    encrypted: EncryptedFile | undefined,
    baseMetadata: Record<string, string>
  ): Promise<Record<string, string>> => {
    const { file, relativePath } = fileWithPath;
    const metadata: Record<string, string> = {
      ...baseMetadata,
      filename: file.name,
      filetype: file.type || "application/octet-stream",
      relativePath,
      isBulk: "true",
      fileIndex: position.index.toString(),
      totalFiles: files.length.toString(),
    };
    if (!key || !encrypted) return metadata;
    // Neutral name and path for the server; the real ones travel encrypted
    const neutralName = `file-${position.alreadyAdded + position.index + 1}.bin`;
    const fileMeta: E2eFileMeta = {
      n: file.name,
      p: relativePath,
      m: file.type || "application/octet-stream",
      s: file.size,
      h: encrypted.headerId,
    };
    return {
      ...metadata,
      filename: neutralName,
      relativePath: neutralName,
      filetype: "application/octet-stream",
      e2eFileMeta: await encryptJson(key.key, fileMeta),
    };
  };

  /**
   * Files before the failed one are already stored under the share link: keep that link and
   * leave only the files still to send selected, so a retry does not duplicate them.
   */
  const keepPartialShare = (
    share: { shareId: string; slug: string },
    progress: { added: number; total: number; failedIndex: number },
    key: E2eKey | null,
    fileError: string
  ) => {
    const { added, total, failedIndex } = progress;
    bulkShareRef.current = { ...share, added, e2eKey: key };
    setError(
      `${fileError} ${t(
        "fileshare.partial_share",
        "{{added}} of {{total}} files were added to the share link. Retry to send the remaining files.",
        { added, total }
      )}`
    );
    setSuccess(shareUrl(share.slug, key));
    setSuccessSlug(share.slug);
    setSuccessSummary(fullSummary);
    setSuccessE2e(!!key);
    setFiles(files.slice(failedIndex));
  };

  const uploadBulkFiles = async (
    key: E2eKey | null,
    baseMetadata: Record<string, string>,
    networkErrorMessage: string
  ) => {
    // On a retry, files already stored under the share are not part of `files` any more
    const alreadyAdded = bulkShareRef.current?.added ?? 0;
    const totalCount = alreadyAdded + files.length;
    let shareSlug: string | null = bulkShareRef.current?.slug ?? null;
    let shareId: string | null = bulkShareRef.current?.shareId ?? null;
    // Progress counts the bytes actually sent (encrypted ones for an E2E share)
    const sentSize = (size: number) => (key ? encryptedSize(size) : size);
    const totalToSend = files.reduce((sum, f) => sum + sentSize(f.file.size), 0);

    const uploadNextFile = async (index: number): Promise<void> => {
      if (index >= files.length) {
        finishAndReset(shareSlug, key);
        return;
      }
      const file = files[index].file;
      const encrypted = key ? new EncryptedFile(file, key.key) : undefined;
      const metadata = await buildBulkFileMetadata(
        files[index],
        { index, alreadyAdded },
        key,
        encrypted,
        baseMetadata
      );
      if (shareId) metadata.bulkShareId = shareId;

      const bytesUploadedSoFar = files
        .slice(0, index)
        .reduce((sum, f) => sum + sentSize(f.file.size), 0);
      let fileProcessed = false;
      let fileErrored = false;
      const fileLabel = `${t("fileshare.file", "File")} ${index + 1}`;

      await startUpload({
        file,
        metadata,
        encrypted,
        translateErrorCode,
        networkErrorMessage,
        onProgress: (bytesUploaded) => {
          if (totalToSend > 0) {
            const percent = Math.round(((bytesUploadedSoFar + bytesUploaded) / totalToSend) * 100);
            progressRef.current?.setProgress(Math.min(percent, 100));
          }
        },
        onAfterResponse: (headers) => {
          if (headers.shareSlug) {
            shareSlug = headers.shareSlug;
            fileProcessed = true;
          }
          if (headers.shareId) shareId = headers.shareId;
        },
        onSuccess: () => {
          if (!fileProcessed) {
            setError(`${fileLabel}: ${networkErrorMessage}`);
            setLoading(false);
          }
        },
        onError: (message) => {
          fileErrored = true;
          setLoading(false);
          if (!shareSlug || !shareId) {
            setError(`${fileLabel}: ${message}`);
            return;
          }
          keepPartialShare(
            { shareId, slug: shareSlug },
            { added: alreadyAdded + index, total: totalCount, failedIndex: index },
            key,
            `${fileLabel}: ${message}`
          );
        },
      });

      if (fileProcessed && !fileErrored) await uploadNextFile(index + 1);
    };

    await uploadNextFile(0);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading) return;
    setError(null);
    setSuccess(null);

    const invalid = selectionError();
    if (invalid) {
      setError(invalid);
      return;
    }

    setLoading(true);
    const networkErrorMessage = t(
      "fileshare.network_error",
      "Network error — could not create share"
    );
    const fail = (message: string) => {
      setError(message);
      setLoading(false);
    };

    try {
      let key: E2eKey | null;
      try {
        key = await resolveE2eKey();
      } catch (keyError) {
        console.error("FileShare: cannot create an encryption key:", keyError);
        fail(t("e2e.encrypt_error", "Encryption failed in this browser."));
        return;
      }

      // A single remaining file after a partial failure still joins the existing bulk share
      const isSingle = files.length === 1 && !bulkShareRef.current;
      if (key && !e2eMetadataFits(note.trim().slice(0, MAX_NOTE_LENGTH), files, isSingle)) {
        fail(
          t(
            "e2e.meta_too_long",
            "The note or a file name is too long for an end-to-end encrypted share. Shorten it and try again."
          )
        );
        return;
      }
      // Created before the metadata, which records its header to bind the name to the content
      const singleEncrypted = isSingle && key ? new EncryptedFile(files[0].file, key.key) : null;
      const baseMetadata = await buildBaseMetadata(
        key,
        isSingle ? files[0].file : null,
        singleEncrypted
      );

      if (isSingle) {
        await uploadSingleFile(key, baseMetadata, singleEncrypted, networkErrorMessage);
      } else {
        await uploadBulkFiles(key, baseMetadata, networkErrorMessage);
      }
    } catch (error) {
      console.error("FileShare error:", error);
      fail(error instanceof Error && error.message ? error.message : networkErrorMessage);
    }
  };

  if (!isAuthenticated && (settingsLoading || !allowAnonFileShare)) {
    return <LockedShare type="file" isLoading={settingsLoading} isLocked={!allowAnonFileShare} />;
  }

  const maxSizeHint = isAuthenticated
    ? t("fileshare.max_size_auth", "{{max}} {{unit}} maximum for authenticated users", {
        max: convertFromMB(Math.round(maxFileSizeAuth / (1024 * 1024)), useGiB),
        unit: useGiB ? "GiB" : "MiB",
      })
    : t("fileshare.max_size_anon", "{{max}} {{unit}} maximum for anonymous users", {
        max: convertFromMB(Math.round(maxFileSizeAnon / (1024 * 1024)), useGiB),
        unit: useGiB ? "GiB" : "MiB",
      });

  return (
    <div className="bg-[var(--surface)] p-6 rounded-[var(--radius-lg)] border border-[var(--border)] w-full max-w-2xl mx-auto text-left">
      <div className="flex items-center gap-4 mb-6">
        <div className="h-12 w-12 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface-hover)] flex items-center justify-center">
          <svg
            aria-hidden="true"
            className="w-6 h-6 text-[var(--primary)]"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12"
            />
          </svg>
        </div>
        <div>
          <h2 className="text-xl font-semibold text-[var(--foreground)]">
            {t("fileshare.title", "Share a file")}
          </h2>
          <p className="text-sm text-[var(--foreground-muted)]">
            {t("fileshare.subtitle", "Upload and share your files securely")}
          </p>
        </div>
      </div>

      <form ref={formRef} onSubmit={handleSubmit} className="space-y-6">
        <FileDropZone
          files={files}
          setFiles={setFiles}
          setError={setError}
          totalSize={totalSize}
          formatFileSize={formatFileSize}
          maxSizeHint={maxSizeHint}
          fileInputRef={fileInputRef}
          dirInputRef={dirInputRef}
        />

        {loading && <UploadProgress ref={progressRef} />}

        <PasswordField
          password={password}
          setPassword={setPassword}
          label={t("fileshare.password_protect", "Password protection")}
          placeholder={t(
            "fileshare.password_placeholder",
            "Optional - leave empty for open access"
          )}
          help={t(
            "fileshare.password_help",
            "Visitors must enter this password to download the files."
          )}
        />

        <E2eToggle enabled={e2e} setEnabled={setE2e} kind="file" />

        <ShareOptions translationPrefix="fileshare" summary={summary}>
          <ExpirationSettings
            expiresDays={expiresDays}
            setExpiresDays={setExpiresDays}
            neverExpires={neverExpires}
            setNeverExpires={setNeverExpires}
            translationPrefix="fileshare"
            loginForMoreParams={{
              maxSize: convertFromMB(maxFileSizeAuth / (1024 * 1024), useGiBForAuth),
              unit: useGiBForAuth ? "GiB" : "MiB",
            }}
          />

          <ViewLimitSettings
            hasViewLimit={hasViewLimit}
            setHasViewLimit={setHasViewLimit}
            maxViews={maxViews}
            setMaxViews={setMaxViews}
            translationPrefix="fileshare"
          />

          <AdvancedSettings
            slug={slug}
            setSlug={setSlug}
            slugPrefix="/f/"
            translationPrefix="fileshare"
            note={note}
            setNote={setNote}
          />
        </ShareOptions>

        <SubmitButton
          loading={loading}
          disabled={loading || files.length === 0}
          loadingText={t("fileshare.creating", "Creating...")}
          submitText={t("fileshare.submit", "Share file")}
          iconPath="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12"
        />
      </form>

      {error && <ShareError error={error} translationPrefix="fileshare" />}

      {success && (
        <ShareSuccess
          url={success}
          slug={successSlug}
          translationPrefix="fileshare"
          summary={successSummary}
          onNewShare={clearSuccess}
          e2e={successE2e}
        />
      )}
    </div>
  );
};

export default FileShare;
