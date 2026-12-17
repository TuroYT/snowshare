"use client";

import dynamic from "next/dynamic";
import Modal from "@/components/ui/Modal";
import { Spinner } from "@/components/ui/Spinner";
import { useTranslation } from "react-i18next";

function PreviewLoading() {
  const { t } = useTranslation();
  return (
    <div
      role="status"
      className="flex flex-col items-center justify-center gap-3 h-full min-h-[400px]"
    >
      <Spinner size="lg" />
      <p className="text-sm text-[var(--foreground-muted)]">{t("loading", "Loading...")}</p>
    </div>
  );
}

const FilePreview = dynamic(() => import("reactjs-file-preview"), {
  ssr: false,
  loading: () => <PreviewLoading />,
});

const PdfViewer = dynamic(() => import("./PdfViewer"), {
  ssr: false,
  loading: () => <PreviewLoading />,
});

interface FilePreviewModalProps {
  isOpen: boolean;
  onClose: () => void;
  fileUrl: string;
  fileName: string;
}

const IMAGE_EXTENSIONS = new Set(["jpg", "jpeg", "png", "gif", "webp"]);
const VIDEO_EXTENSIONS = new Set(["mp4", "webm", "ogg"]);

/**
 * File type for reactjs-file-preview. Without it the library starts in "unknown" (rendering
 * its error image) and downloads the whole file once just to read its Content-Type, because
 * share URLs carry no file extension.
 */
function previewFileType(extension: string): "image" | "video" | undefined {
  if (IMAGE_EXTENSIONS.has(extension)) return "image";
  if (VIDEO_EXTENSIONS.has(extension)) return "video";
  return undefined;
}

const SUPPORTED_EXTENSIONS = new Set([
  // Images
  "jpg",
  "jpeg",
  "png",
  "gif",
  "webp",
  // Documents
  "pdf",
  // Video
  "mp4",
  "webm",
  "ogg",
]);

function extensionOf(fileName: string): string {
  return fileName.split(".").pop()?.toLowerCase() || "";
}

/** Whether the modal can show this file (from its name). */
export function isPreviewable(fileName: string): boolean {
  return SUPPORTED_EXTENSIONS.has(extensionOf(fileName));
}

export default function FilePreviewModal({
  isOpen,
  onClose,
  fileUrl,
  fileName,
}: Readonly<FilePreviewModalProps>) {
  const { t } = useTranslation();
  // Derived during render so the very first render already knows the file type
  const fileExtension = extensionOf(fileName);
  const isSupported = isPreviewable(fileName);

  const error = isSupported
    ? null
    : t("file_preview.unsupported_format", "This file type is not supported for preview");

  const isPdf = fileExtension === "pdf";

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={fileName} size="xl">
      <div className="min-h-[400px] flex flex-col">
        {error && (
          <div className="flex-1 flex items-center justify-center">
            <div className="text-center max-w-md">
              <div className="mx-auto h-16 w-16 flex items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] border border-[color-mix(in_srgb,var(--warning)_30%,transparent)] mb-4">
                <svg
                  aria-hidden="true"
                  className="h-8 w-8 text-[var(--warning-text)]"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-2.5L13.732 4c-.77-.833-1.964-.833-2.732 0L4.082 16.5c-.77.833.192 2.5 1.732 2.5z"
                  />
                </svg>
              </div>
              <h3 className="text-lg font-semibold text-[var(--foreground)] mb-2">
                {t("file_preview.preview_unavailable", "Preview Unavailable")}
              </h3>
              <p className="text-[var(--foreground-muted)] mb-4">{error}</p>
              {!isSupported && (
                <div className="text-sm text-[var(--foreground-muted)] bg-[var(--background)] rounded-[var(--radius)] p-3 border border-[var(--border)]">
                  <p className="font-medium mb-2">
                    {t("file_preview.supported_formats", "Supported formats:")}
                  </p>
                  <p className="text-xs">{t("file_preview.supported_formats_list")}</p>
                </div>
              )}
            </div>
          </div>
        )}
        {!error && isPdf && (
          <div className="flex-1 overflow-hidden">
            <PdfViewer fileUrl={fileUrl} />
          </div>
        )}
        {!error && !isPdf && (
          <div className="flex-1 bg-[var(--background)] rounded-[var(--radius)] overflow-hidden">
            <FilePreview
              preview={fileUrl}
              fileType={previewFileType(fileExtension)}
              errorImage="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='200' height='200' viewBox='0 0 200 200'%3E%3Crect fill='%23374151' width='200' height='200'/%3E%3Ctext x='50%25' y='50%25' dominant-baseline='middle' text-anchor='middle' font-family='sans-serif' font-size='14' fill='%239ca3af'%3EError loading file%3C/text%3E%3C/svg%3E"
            />
          </div>
        )}
      </div>
    </Modal>
  );
}
