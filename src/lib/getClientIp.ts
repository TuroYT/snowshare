import { isIP } from "node:net";
import type { NextRequest } from "next/server";

const LOCALHOST = "127.0.0.1";

/**
 * Header set by the custom server (server.js) with the client IP it resolved from the socket.
 * server.js always overwrites it, so clients cannot forge it.
 */
export const CLIENT_IP_HEADER = "x-snowshare-client-ip";

/**
 * Number of trusted reverse proxies in front of the app (TRUSTED_PROXY_COUNT, default 0).
 *
 * Each proxy appends the address it received the request from to X-Forwarded-For, so the
 * client IP is the N-th entry counted from the right. Entries further left are supplied by
 * the client and can be forged, so they are never trusted.
 * 0 (the default) means the app is exposed directly: forwarding headers are ignored, the socket
 * address is used. Deployments behind a reverse proxy must set it to the number of proxies.
 */
export function getTrustedProxyCount(): number {
  const parsed = Number.parseInt(process.env.TRUSTED_PROXY_COUNT || "", 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function normalizeIp(value: string | null | undefined): string | null {
  if (!value) return null;
  let ip = value.trim();
  if (ip.startsWith("::ffff:") && isIP(ip.slice(7)) === 4) {
    ip = ip.slice(7);
  }
  if (ip === "::1") return LOCALHOST;
  return isIP(ip) ? ip : null;
}

/**
 * Resolve the client IP from raw header values. Shared by Next.js routes and server.js.
 *
 * Lookup order:
 * 1. X-Forwarded-For — the entry appended by the outermost trusted proxy (see TRUSTED_PROXY_COUNT).
 * 2. X-Real-IP.
 * 3. The socket remote address, when available.
 * 4. "127.0.0.1".
 * Values that are not valid IP addresses are ignored.
 */
export function resolveClientIp(sources: {
  forwardedFor?: string | null;
  realIp?: string | null;
  remoteAddress?: string | null;
}): string {
  if (getTrustedProxyCount() === 0) {
    return normalizeIp(sources.remoteAddress) || LOCALHOST;
  }

  if (sources.forwardedFor) {
    const hops = sources.forwardedFor
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    // Fewer hops than trusted proxies: the leftmost entry would be client-supplied, so skip it
    const index = hops.length - getTrustedProxyCount();
    if (index >= 0) {
      const ip = normalizeIp(hops[index]);
      if (ip) return ip;
    }
  }

  return normalizeIp(sources.realIp) || normalizeIp(sources.remoteAddress) || LOCALHOST;
}

/**
 * Retrieve the client's IP address from a NextRequest.
 *
 * Behind the custom server (the normal case) the IP resolved by server.js from the socket is
 * used. Without it (plain `next dev`/`next start`), forwarding headers are the only source.
 */
export function getClientIp(request: NextRequest): string {
  return getClientIpFromHeaders((name) => request.headers.get(name));
}

/**
 * Same as getClientIp() for callers that only have a header getter (e.g. the NextAuth
 * `authorize()` request, whose headers are a plain object).
 */
export function getClientIpFromHeaders(
  header: (name: string) => string | null | undefined
): string {
  const resolved = normalizeIp(header(CLIENT_IP_HEADER));
  if (resolved) return resolved;
  return resolveClientIp({
    forwardedFor: header("x-forwarded-for"),
    realIp: header("x-real-ip"),
  });
}
