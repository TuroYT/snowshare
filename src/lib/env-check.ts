/**
 * Startup checks for deployment-critical environment variables.
 * Pure functions: only server.js calls them at boot, so Jest and `next build` are not affected.
 */

export const MIN_SECRET_LENGTH = 32;

/** Values shipped in .env.example, docker-compose.yml, the docs and the README. Compared in lower case. */
const KNOWN_PLACEHOLDER_SECRETS = new Set([
  "changeme-in-prod",
  "your-secret-key-here",
  "changeme",
  "change-me",
  "secret",
  "your-secret",
  "supersecret",
]);

export const SECRET_HELP =
  "Generate one with: openssl rand -base64 32 (then set it as NEXTAUTH_SECRET in your environment or .env file).";

/** Returns a human readable problem with the secret, or null when it is acceptable. */
export function getSecretProblem(secret: string | undefined | null): string | null {
  if (secret === undefined || secret === null || secret.trim() === "") {
    return "NEXTAUTH_SECRET is missing or empty.";
  }
  if (KNOWN_PLACEHOLDER_SECRETS.has(secret.trim().toLowerCase())) {
    return "NEXTAUTH_SECRET is a known placeholder value.";
  }
  if (secret.length < MIN_SECRET_LENGTH) {
    return `NEXTAUTH_SECRET is too short (${secret.length} characters, at least ${MIN_SECRET_LENGTH} required).`;
  }
  return null;
}

/** Throws an Error with a clear message when the secret is not safe to run with. */
export function assertSecureSecret(secret: string | undefined | null): void {
  const problem = getSecretProblem(secret);
  if (problem) {
    throw new Error(`${problem} ${SECRET_HELP}`);
  }
}
