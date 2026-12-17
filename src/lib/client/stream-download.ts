/**
 * Saves a stream produced in the page (decrypted end-to-end encrypted files) to disk.
 *
 * Preferred path: the relay service worker (public/e2e-download-sw.js) turns the stream into a
 * regular browser download, written to disk as it is produced, whatever the file size. When
 * service workers are unavailable (private windows in some browsers, blocked by policy) or the
 * worker does not pick the download up, the stream is collected into a Blob instead, which
 * needs the whole file in memory.
 */

const SW_URL = "/e2e-download-sw.js";
const SW_SCOPE = "/__e2e-download/";
const ACTIVATION_TIMEOUT_MS = 10_000;
/** Time for the browser to start the download (first pull) before falling back */
const START_TIMEOUT_MS = 10_000;
const KEEPALIVE_INTERVAL_MS = 10_000;
/** No message from the worker for this long during a download: it was stopped */
const WORKER_SILENCE_LIMIT_MS = 45_000;
/**
 * Largest download collected in memory when the worker cannot be used. Above it the tab
 * would likely run out of memory after downloading everything: better to refuse up front.
 */
export const MEMORY_DOWNLOAD_MAX_BYTES = 1024 * 1024 * 1024;

/** The file is too large to be saved without the relay worker in this browser. */
export class DownloadTooLargeError extends Error {
  constructor() {
    super("Too large to save without the download relay");
    this.name = "DownloadTooLargeError";
  }
}

export interface StreamDownload {
  filename: string;
  /** Exact number of bytes the stream produces, when known (shown as download progress) */
  size?: number | null;
  stream: ReadableStream<Uint8Array>;
}

/** The user cancelled the download in the browser: not a failure to report. */
export class DownloadCancelledError extends Error {
  constructor() {
    super("Download cancelled");
    this.name = "DownloadCancelledError";
  }
}

let registrationPromise: Promise<ServiceWorker | null> | null = null;

function waitForActivation(worker: ServiceWorker): Promise<ServiceWorker | null> {
  if (worker.state === "activated") return Promise.resolve(worker);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ACTIVATION_TIMEOUT_MS);
    worker.addEventListener("statechange", () => {
      if (worker.state === "activated") {
        clearTimeout(timer);
        resolve(worker);
      } else if (worker.state === "redundant") {
        clearTimeout(timer);
        resolve(null);
      }
    });
  });
}

/** The active relay worker, registered on first use; null when it cannot be used. */
async function getRelayWorker(): Promise<ServiceWorker | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  registrationPromise ??= navigator.serviceWorker
    .register(SW_URL, { scope: SW_SCOPE })
    .then((registration) => {
      const worker = registration.active ?? registration.waiting ?? registration.installing;
      return worker ? waitForActivation(worker) : null;
    })
    .catch((error) => {
      console.error("stream-download: service worker registration failed:", error);
      return null;
    });
  const worker = await registrationPromise;
  // Retry the registration next time if it failed (it may have been a transient error)
  if (!worker) registrationPromise = null;
  return worker;
}

function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Saves a Blob through a temporary object URL. */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Give the browser time to start reading the blob before releasing it
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

async function saveInMemory({ filename, size, stream }: StreamDownload): Promise<void> {
  if ((size ?? 0) > MEMORY_DOWNLOAD_MAX_BYTES) {
    await stream
      .cancel()
      .catch((error) =>
        console.error("stream-download: cancel of a too large download failed:", error)
      );
    throw new DownloadTooLargeError();
  }
  const blob = await new Response(stream).blob();
  saveBlob(blob, filename);
}

type RelayOutcome = "done" | "not-started";

/**
 * Pipes the stream to the relay worker. Resolves "not-started" if the browser never asked for
 * the first chunk (the worker did not intercept the download): the stream is then untouched.
 */
function relay(worker: ServiceWorker, download: StreamDownload): Promise<RelayOutcome> {
  return new Promise<RelayOutcome>((resolve, reject) => {
    const id = randomId();
    const channel = new MessageChannel();
    const port = channel.port1;
    const reader = download.stream.getReader();
    let started = false;
    let settled = false;
    let iframe: HTMLIFrameElement | null = null;
    // Workers from version 2 answer pings on the port: lets us notice one stopped mid-download
    let answersPings = false;
    let lastHeard = Date.now();

    const keepAlive = setInterval(() => {
      worker.postMessage({ type: "ping" });
      if (!started || !answersPings) return;
      if (Date.now() - lastHeard > WORKER_SILENCE_LIMIT_MS) {
        void reader
          .cancel()
          .catch((error) => console.error("stream-download: cancel after silence failed:", error));
        finish(new Error("The download relay stopped responding"));
        return;
      }
      port.postMessage({ type: "ping" });
    }, KEEPALIVE_INTERVAL_MS);

    const cleanup = () => {
      clearInterval(keepAlive);
      clearTimeout(startTimer);
      port.onmessage = null;
      // Let messages already posted (an "error" for the worker) go out before closing
      setTimeout(() => port.close(), 5_000);
      // Removing the frame right away can abort the download in some browsers
      const frame = iframe;
      setTimeout(() => frame?.remove(), 60_000);
    };

    const finish = (outcome: RelayOutcome | Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (outcome instanceof Error) reject(outcome);
      else resolve(outcome);
    };

    const startTimer = setTimeout(() => {
      if (!started) {
        iframe?.remove();
        iframe = null;
        // If the worker picks the request up late after all, make it fail instead of hanging
        // at 0 bytes next to the in-memory copy, and drop it if it is still pending
        port.postMessage({ type: "error", message: "Download started another way" });
        worker.postMessage({ type: "forget", id });
        // Nothing was read: hand the stream back for the in-memory fallback
        reader.releaseLock();
        finish("not-started");
      }
    }, START_TIMEOUT_MS);

    port.onmessage = async (event) => {
      const type = event.data?.type;
      lastHeard = Date.now();
      if (type === "pong") return;
      if (type === "registered") {
        answersPings = typeof event.data?.version === "number" && event.data.version >= 2;
        iframe = document.createElement("iframe");
        iframe.hidden = true;
        // No file name in the URL: if the worker ever missed it, the request would reach the
        // server (and its logs). The name comes from Content-Disposition.
        iframe.src = `${SW_SCOPE}${id}`;
        document.body.appendChild(iframe);
        return;
      }
      if (type === "cancel") {
        await reader
          .cancel()
          .catch((error) => console.error("stream-download: cancel failed:", error));
        finish(new DownloadCancelledError());
        return;
      }
      if (type !== "pull") return;
      started = true;
      try {
        const { done, value } = await reader.read();
        if (done) {
          port.postMessage({ type: "end" });
          finish("done");
          return;
        }
        // Copy into a buffer of its own so it can be transferred without detaching shared memory
        const chunk = value.slice().buffer;
        port.postMessage({ type: "chunk", chunk }, [chunk]);
      } catch (error) {
        port.postMessage({
          type: "error",
          message: error instanceof Error ? error.message : "Download failed",
        });
        finish(error instanceof Error ? error : new Error("Download failed"));
      }
    };

    worker.postMessage(
      {
        type: "register",
        id,
        filename: download.filename,
        size: download.size ?? null,
      },
      [channel.port2]
    );
  });
}

/**
 * Saves the stream as a file. Rejects with the stream's error (for instance a failed
 * decryption) if it fails while being read.
 */
/**
 * Whether a download of this size can be saved here: always with the relay worker, up to
 * MEMORY_DOWNLOAD_MAX_BYTES without it. Lets the page refuse before downloading anything.
 */
export async function canSaveDownload(size: number): Promise<boolean> {
  if (size <= MEMORY_DOWNLOAD_MAX_BYTES) return true;
  return (await getRelayWorker()) !== null;
}

export async function saveStream(download: StreamDownload): Promise<void> {
  const worker = await getRelayWorker();
  if (worker) {
    const outcome = await relay(worker, download);
    if (outcome === "done") return;
  }
  await saveInMemory(download);
}
