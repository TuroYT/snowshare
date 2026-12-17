/*
 * SnowShare end-to-end download relay.
 *
 * End-to-end encrypted files are decrypted by the share page, in the browser. To save a large
 * file without holding it in memory, the page streams the decrypted bytes to this worker over a
 * MessageChannel, and the worker answers a navigation to /__e2e-download/<id> with them,
 * so the browser writes the file to disk as it arrives. Nothing here talks to the server, and the
 * key never reaches this worker: it only sees plaintext chunks the page chose to send.
 */
const PREFIX = "/__e2e-download/";
// Sent to the page: from version 2 the worker answers "ping" on the download port
const RELAY_VERSION = 2;
const PENDING_TTL_MS = 60 * 1000;
const pending = new Map();

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

function prunePending() {
  const now = Date.now();
  for (const [id, entry] of pending) {
    if (now - entry.createdAt > PENDING_TTL_MS) {
      entry.port.postMessage({ type: "cancel" });
      pending.delete(id);
    }
  }
}

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || typeof data !== "object") return;
  if (data.type === "register" && typeof data.id === "string" && event.ports[0]) {
    prunePending();
    const port = event.ports[0];
    pending.set(data.id, {
      port,
      filename: String(data.filename || "download"),
      size: Number.isSafeInteger(data.size) ? data.size : null,
      createdAt: Date.now(),
    });
    port.postMessage({ type: "registered", version: RELAY_VERSION });
  } else if (data.type === "forget" && typeof data.id === "string") {
    // The page gave up on this download before the browser requested it
    pending.delete(data.id);
  }
  // "ping" messages only keep the worker alive during long downloads
});

function contentDisposition(filename) {
  const clean = filename.replace(/[\r\n"\\]/g, "_");
  const ascii = clean.replace(/[^\x20-\x7e]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(clean)}`;
}

function relayStream(port) {
  let waiting = null;
  return new ReadableStream({
    start(controller) {
      port.onmessage = (event) => {
        const data = event.data || {};
        if (data.type === "ping") {
          // Lets the page notice when this worker was stopped mid-download
          port.postMessage({ type: "pong" });
          return;
        }
        const resolve = waiting;
        waiting = null;
        if (data.type === "chunk") {
          controller.enqueue(new Uint8Array(data.chunk));
        } else if (data.type === "end") {
          controller.close();
        } else if (data.type === "error") {
          controller.error(new Error(data.message || "Download failed"));
        }
        if (resolve) resolve();
      };
    },
    pull() {
      return new Promise((resolve) => {
        waiting = resolve;
        port.postMessage({ type: "pull" });
      });
    },
    cancel() {
      port.postMessage({ type: "cancel" });
    },
  });
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(PREFIX)) return;

  const id = url.pathname.slice(PREFIX.length).split("/")[0];
  const entry = pending.get(id);
  if (!entry) {
    event.respondWith(new Response("This download link has expired.", { status: 404 }));
    return;
  }
  pending.delete(id);

  const headers = {
    "Content-Type": "application/octet-stream",
    "Content-Disposition": contentDisposition(entry.filename),
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  };
  if (entry.size !== null) headers["Content-Length"] = String(entry.size);

  event.respondWith(new Response(relayStream(entry.port), { headers }));
});
