import { prisma } from "@/lib/prisma";
import type { Settings } from "@/generated/prisma";
import {
  SETTINGS_SECRET_FIELDS,
  decryptSettingsSecrets,
  encryptSettingSecret,
  isEncryptedSecret,
} from "@/lib/settings-secrets";

const SETTINGS_CACHE_TTL_MS = 30 * 1000;

interface SettingsCacheEntry {
  value: Settings | null;
  expiresAt: number;
  pending?: Promise<Settings | null>;
}

// Kept on globalThis so the Next.js bundle and server.js (tsx) share one cache per process
const globalForSettings = globalThis as unknown as {
  __snowshareSettingsCache?: SettingsCacheEntry;
  __snowshareSettingsGeneration?: number;
};

function currentGeneration(): number {
  return globalForSettings.__snowshareSettingsGeneration ?? 0;
}

/**
 * One-time, idempotent upgrade: encrypts secrets still stored as plaintext.
 * Each update only matches the exact plaintext value that was read, so a concurrent
 * admin write or a second instance running the same upgrade is never overwritten.
 */
export async function upgradeLegacySettingsSecrets(row: Settings): Promise<void> {
  for (const field of SETTINGS_SECRET_FIELDS) {
    const stored = row[field];
    if (!stored || isEncryptedSecret(stored)) continue;
    try {
      await prisma.settings.updateMany({
        where: { id: row.id, [field]: stored },
        data: { [field]: encryptSettingSecret(stored) },
      });
    } catch (error) {
      // Prisma errors can echo query arguments (the plaintext secret): log only a safe code
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String((error as { code: unknown }).code)
          : error instanceof Error
            ? error.name
            : "unknown";
      console.error(`Settings: failed to encrypt legacy plaintext ${field} (${code})`);
    }
  }
}

async function loadSettings(): Promise<Settings | null> {
  const row = (await prisma.settings.findFirst()) ?? null;
  if (!row) return null;
  await upgradeLegacySettingsSecrets(row);
  return decryptSettingsSecrets(row);
}

/**
 * Returns the Settings row with secrets decrypted, cached in memory for a short TTL.
 * Hot paths (downloads, uploads, auth, quotas) read settings on every request;
 * call invalidateSettingsCache() after any write to the Settings table.
 * The result holds clear secrets: never send it to a client.
 */
export async function getSettingsCached(): Promise<Settings | null> {
  const now = Date.now();
  const cached = globalForSettings.__snowshareSettingsCache;
  if (cached && cached.expiresAt > now) return cached.value;
  if (cached?.pending) return cached.pending;

  // A fetch only fills the cache if no invalidation happened since it started
  const generation = currentGeneration();
  const pending = loadSettings()
    .then((settings) => {
      if (currentGeneration() === generation) {
        globalForSettings.__snowshareSettingsCache = {
          value: settings,
          expiresAt: Date.now() + SETTINGS_CACHE_TTL_MS,
        };
      }
      return settings;
    })
    .catch((error) => {
      if (currentGeneration() === generation) {
        globalForSettings.__snowshareSettingsCache = undefined;
      }
      throw error;
    });

  globalForSettings.__snowshareSettingsCache = {
    value: cached?.value ?? null,
    expiresAt: 0,
    pending,
  };
  return pending;
}

/** Drops the cached settings so the next read hits the database. */
export function invalidateSettingsCache(): void {
  globalForSettings.__snowshareSettingsGeneration = currentGeneration() + 1;
  globalForSettings.__snowshareSettingsCache = undefined;
}

/**
 * Returns the (cached) Settings row, creating it on first run.
 * Every column has a database default, so the row is created empty.
 */
export async function getOrCreateSettings(): Promise<Settings> {
  const existing = await getSettingsCached();
  if (existing) return existing;
  const created = await prisma.settings.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
  invalidateSettingsCache();
  return created;
}

const DEFAULTS = {
  appName: "SnowShare",
  appDescription: "Share your files, pastes, and URLs securely",
  primaryColor: "#3B82F6",
  primaryHover: "#2563EB",
  primaryDark: "#1E40AF",
  secondaryColor: "#8B5CF6",
  secondaryHover: "#7C3AED",
  secondaryDark: "#6D28D9",
  backgroundColor: "#111827",
  surfaceColor: "#1F2937",
  textColor: "#F9FAFB",
  textMuted: "#D1D5DB",
  borderColor: "#374151",
  fontFamily: "Geist",
};

const defaultSettings = {
  settings: {
    allowSignin: true,
    allowAnonFileShare: true,
    anoMaxUpload: 2048,
    authMaxUpload: 51200,
    anoIpQuota: 4096,
    authIpQuota: 102400,
    appName: DEFAULTS.appName,
    appDescription: DEFAULTS.appDescription,
    logoUrl: null,
    faviconUrl: null,
    primaryColor: DEFAULTS.primaryColor,
    primaryHover: DEFAULTS.primaryHover,
    primaryDark: DEFAULTS.primaryDark,
    secondaryColor: DEFAULTS.secondaryColor,
    secondaryHover: DEFAULTS.secondaryHover,
    secondaryDark: DEFAULTS.secondaryDark,
    backgroundColor: DEFAULTS.backgroundColor,
    backgroundImageUrl: null,
    surfaceColor: DEFAULTS.surfaceColor,
    textColor: DEFAULTS.textColor,
    textMuted: DEFAULTS.textMuted,
    borderColor: DEFAULTS.borderColor,
    fontFamily: DEFAULTS.fontFamily,
  },
};

export async function getPublicSettings() {
  // No DATABASE_URL during static build/prerender: skip Prisma and return defaults
  if (!process.env.DATABASE_URL) {
    return defaultSettings;
  }

  try {
    const s = await getOrCreateSettings();

    return {
      settings: {
        allowSignin: s.allowSignin,
        allowAnonFileShare: s.allowAnonFileShare,
        anoMaxUpload: s.anoMaxUpload,
        authMaxUpload: s.authMaxUpload,
        appName: s.appName,
        appDescription: s.appDescription,
        logoUrl: s.logoUrl,
        faviconUrl: s.faviconUrl,
        primaryColor: s.primaryColor,
        primaryHover: s.primaryHover,
        primaryDark: s.primaryDark,
        secondaryColor: s.secondaryColor,
        secondaryHover: s.secondaryHover,
        secondaryDark: s.secondaryDark,
        backgroundColor: s.backgroundColor,
        backgroundImageUrl: s.backgroundImageUrl,
        surfaceColor: s.surfaceColor,
        textColor: s.textColor,
        textMuted: s.textMuted,
        borderColor: s.borderColor,
        fontFamily: s.fontFamily,
      },
    } as const;
  } catch (error) {
    console.warn(
      "failed to fetch settings from database, note that this is expected during static builds/prerendering:",
      error instanceof Error ? error.message : error
    );
    return defaultSettings;
  }
}
