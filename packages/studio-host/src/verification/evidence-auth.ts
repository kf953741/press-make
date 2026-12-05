import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { link, mkdir, open, rm } from "node:fs/promises";
import path from "node:path";
import { assertNoSymlinkPath, readRegularFileBounded } from "@pressmake/core";
import { isValidSha256Hex } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";

// In-process signing key for memory-resident evidence records.
const processSigningKey = randomBytes(32);

export function sealVerificationEvidence(digest: string, signingKey: Buffer = processSigningKey): string {
  return createHmac("sha256", signingKey).update(digest).digest("hex");
}

export function isVerificationEvidenceSealValid(
  digest: string,
  seal: string,
  signingKey: Buffer = processSigningKey,
): boolean {
  if (!isValidSha256Hex(seal)) return false;
  const expected = Buffer.from(sealVerificationEvidence(digest, signingKey), "hex");
  const actual = Buffer.from(seal, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export interface PersistentEvidenceSigningKey {
  readonly keyId: string;
  readonly key: Buffer;
  readonly keyPath: string;
}

const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

/**
 * Loads or atomically creates a project/store-scoped 256-bit HMAC signing key under
 * `<storeRoot>/evidence/.signing-key` (mode 0o600, symlink-checked) so CAS-persisted
 * verification evidence can be cryptographically verified across host restarts.
 */
export async function loadOrCreatePersistentEvidenceSigningKey(
  storeRoot: string,
): Promise<PersistentEvidenceSigningKey> {
  const resolvedRoot = path.resolve(storeRoot);
  await assertNoSymlinkPath(resolvedRoot, { leaf: "directory" });
  const evidenceDir = path.join(resolvedRoot, "evidence");
  await mkdir(evidenceDir, { recursive: true });
  await assertNoSymlinkPath(evidenceDir, { leaf: "directory" });

  const keyPath = path.join(evidenceDir, ".signing-key");
  await assertNoSymlinkPath(keyPath, { leaf: "file", allowMissing: true });

  const parseHexKey = (raw: Buffer): PersistentEvidenceSigningKey => {
    const hex = raw.toString("utf8").trim();
    if (!isValidSha256Hex(hex)) {
      throw new Error(`Corrupted persistent evidence signing key at ${keyPath}`);
    }
    const key = Buffer.from(hex, "hex");
    return {
      keyId: sha256Hex(key).slice(0, 16),
      key,
      keyPath,
    };
  };

  try {
    const existing = await readRegularFileBounded(keyPath, 256);
    return parseHexKey(existing);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  const generated = randomBytes(32);
  const generatedHex = `${generated.toString("hex")}\n`;
  const temporaryKey = path.join(evidenceDir, `.signing-key-${randomUUID()}.tmp`);
  try {
    const handle = await open(
      temporaryKey,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW,
      0o600,
    );
    try {
      await handle.writeFile(generatedHex, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    // Publish only a complete key and never replace a concurrently created key.
    await link(temporaryKey, keyPath);
    return {
      keyId: sha256Hex(generated).slice(0, 16),
      key: generated,
      keyPath,
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      await assertNoSymlinkPath(keyPath, { leaf: "file" });
      const raced = await readRegularFileBounded(keyPath, 256);
      return parseHexKey(raced);
    }
    throw err;
  } finally {
    await rm(temporaryKey, { force: true }).catch(() => {});
  }
}
