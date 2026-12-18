#!/usr/bin/env node
/**
 * Re-encrypts every value stored with NEXTAUTH_SECRET (2FA secrets, OAuth client secrets, the
 * Settings secrets) from OLD_NEXTAUTH_SECRET to NEXTAUTH_SECRET, in one transaction.
 *
 *   OLD_NEXTAUTH_SECRET=... NEXTAUTH_SECRET=... npm run secret:rotate [-- --dry-run] [-- --skip-undecryptable]
 *
 * Stop the app first. Prints counts only, never secret values.
 */
import { prisma } from "@/lib/prisma";
import { assertSecureSecret } from "@/lib/env-check";
import {
  SETTINGS_SECRET_FIELDS,
  planRotation,
  type RotationItem,
  type RotationUpdate,
} from "@/lib/secret-rotation";

async function main(): Promise<number> {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has("--dry-run");
  const skipUndecryptable = args.has("--skip-undecryptable");
  const oldSecret = process.env.OLD_NEXTAUTH_SECRET;
  const newSecret = process.env.NEXTAUTH_SECRET;

  if (!oldSecret) {
    console.error("OLD_NEXTAUTH_SECRET is missing: set it to the secret currently in use.");
    return 1;
  }
  if (!newSecret) {
    console.error("NEXTAUTH_SECRET is missing: set it to the new secret.");
    return 1;
  }
  if (oldSecret === newSecret) {
    console.error("OLD_NEXTAUTH_SECRET and NEXTAUTH_SECRET are identical: nothing to rotate.");
    return 1;
  }
  try {
    assertSecureSecret(newSecret);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }

  const [users, providers, settings] = await Promise.all([
    prisma.user.findMany({
      where: { totpSecret: { not: null } },
      select: { id: true, totpSecret: true },
    }),
    prisma.oAuthProvider.findMany({ select: { id: true, clientSecret: true } }),
    prisma.settings.findMany(),
  ]);

  const items: RotationItem[] = [
    ...users.map((u) => ({ table: "User", id: u.id, field: "totpSecret", value: u.totpSecret })),
    ...providers.map((p) => ({
      table: "OAuthProvider",
      id: p.id,
      field: "clientSecret",
      value: p.clientSecret,
    })),
    ...settings.flatMap((s) =>
      SETTINGS_SECRET_FIELDS.map((field) => ({
        table: "Settings",
        id: s.id,
        field,
        value: (s as unknown as Record<string, string | null | undefined>)[field],
      }))
    ),
  ];

  const plan = planRotation(items, oldSecret, newSecret, { skipUndecryptable });

  console.log(dryRun ? "Dry run, nothing is written." : "Rotation summary:");
  for (const [key, c] of Object.entries(plan.counts)) {
    console.log(
      `  ${key}: ${c.rotated} to re-encrypt, ${c.plaintext} plaintext (left untouched), ` +
        `${c.empty} empty, ${c.undecryptable} undecryptable`
    );
  }

  if (plan.aborted) {
    console.error(
      "Aborted, nothing was written: some values could not be decrypted with OLD_NEXTAUTH_SECRET " +
        "(wrong old secret?). Use --skip-undecryptable to rotate the others and leave these as they are."
    );
    return 1;
  }
  if (dryRun) {
    console.log(`${plan.updates.length} value(s) would be re-encrypted.`);
    return 0;
  }

  await prisma.$transaction(
    async (tx) => {
      for (const update of plan.updates) {
        await applyUpdate(tx, update);
      }
    },
    { timeout: 120_000 }
  );
  console.log(
    `Done: ${plan.updates.length} value(s) re-encrypted. You can start the app with the new secret.`
  );
  return 0;
}

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

async function applyUpdate(tx: Tx, update: RotationUpdate): Promise<void> {
  const data = { [update.field]: update.value };
  if (update.table === "User") {
    await tx.user.update({ where: { id: String(update.id) }, data });
  } else if (update.table === "OAuthProvider") {
    await tx.oAuthProvider.update({ where: { id: String(update.id) }, data });
  } else {
    await tx.settings.update({ where: { id: Number(update.id) }, data });
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error("Rotation failed, nothing was written:", error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
