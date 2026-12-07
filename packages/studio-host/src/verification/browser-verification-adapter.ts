import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  assertNoSymlinkPath,
  readRegularFileBounded,
  renameWithWindowsRetry,
  type LocalCasStore,
} from "@pressmake/core";
import {
  canonicalJson,
  isValidSha256Hex,
  type BuiltArtifact,
  type PlaytestEvidence,
  type PlaytestProfile,
} from "@pressmake/protocol";
import { sha256FileStreaming, sha256Hex } from "@pressmake/protocol/node";
import {
  IN_PAGE_INSTALL_DELIVERY_HEALTH_PROBE_FN,
  UI_LAYOUT_AUDIT_DEFAULTS,
  UI_LAYOUT_REPAIR_GUARDRAIL,
  createReplayUiLayoutAudit,
  rankAndCapUiLayoutFixHints,
  startSealedArtifactServer,
  type SealedArtifactServer,
  type UiLayoutAuditIssue,
} from "@pressmake/playtest/kernel";
import {
  isVerificationEvidenceSealValid,
  loadOrCreatePersistentEvidenceSigningKey,
  sealVerificationEvidence,
} from "./evidence-auth.js";
import {
  VerificationDriverKindSchema,
  VerificationEnvironmentProfileSchema,
  VerificationEvidenceRecordSchema,
  verifyEvidenceIntegrity,
  verifyEvidenceStructuralIntegrity,
  type VerificationDriver,
  type VerificationEnvironmentProfile,
  type VerificationEvidenceRecord,
  type VerificationMilestoneKind,
  type VerificationMilestoneObservation,
  type VerificationMilestoneSpec,
  type VerificationObservedEvent,
} from "./verification-contract.js";
import type { VerificationEvidencePersistenceAdapter } from "./verification-scheduler.js";

// --- CAS-Persisted Signed Verification Evidence Envelope (Cross-Process Integrity) ---

export const VerificationEvidenceProvenanceSchema = z
  .object({
    documentHash: z.string().refine(isValidSha256Hex, "documentHash must be 64-char SHA-256 hex"),
    codeHash: z.string().refine(isValidSha256Hex, "codeHash must be 64-char SHA-256 hex"),
    runtimePackVersion: z.string().trim().min(1).max(128),
    assetSetHash: z.string().refine(isValidSha256Hex, "assetSetHash must be 64-char SHA-256 hex"),
    artifactDigest: z.string().refine(isValidSha256Hex, "artifactDigest must be 64-char SHA-256 hex").optional(),
    requirementVersion: z.string().trim().min(1).max(128).optional(),
    compilationReceiptId: z.string().refine(isValidSha256Hex).optional(),
    driverKind: VerificationDriverKindSchema,
    driverVersion: z.string().trim().min(1).max(160),
    testVersion: z.string().trim().min(1).max(128),
    environmentProfile: VerificationEnvironmentProfileSchema,
    savedAt: z.string().datetime(),
  })
  .strict();
export type VerificationEvidenceProvenance = z.infer<typeof VerificationEvidenceProvenanceSchema>;

export const CasPersistedVerificationEvidenceEnvelopeSchema = z
  .object({
    schemaVersion: z.literal(1),
    projectId: z.string().trim().min(1).max(128),
    evidenceId: z.string().refine(isValidSha256Hex),
    cacheKey: z.string().refine(isValidSha256Hex),
    evidenceDigest: z.string().refine(isValidSha256Hex),
    payloadSha256: z.string().refine(isValidSha256Hex),
    keyId: z.string().trim().min(8).max(64),
    provenance: VerificationEvidenceProvenanceSchema,
    record: VerificationEvidenceRecordSchema,
    persistentSeal: z.string().refine(isValidSha256Hex),
  })
  .strict();
export type CasPersistedVerificationEvidenceEnvelope = z.infer<
  typeof CasPersistedVerificationEvidenceEnvelopeSchema
>;

export interface PersistedEvidenceSaveResult {
  readonly filePath: string;
  readonly blobPath: string;
  readonly cacheIndexPath: string;
  readonly payloadSha256: string;
  readonly persistentSeal: string;
  readonly keyId: string;
  readonly envelope: CasPersistedVerificationEvidenceEnvelope;
}

export interface PersistedEvidenceLoadResult {
  readonly valid: boolean;
  readonly evidence?: VerificationEvidenceRecord;
  readonly envelope?: CasPersistedVerificationEvidenceEnvelope;
  readonly reason?: string;
}

const MAX_EVIDENCE_ENVELOPE_BYTES = 16 * 1024 * 1024;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

async function writeAtomicSymlinkSafe(destPath: string, content: Buffer | string): Promise<void> {
  const dir = path.dirname(destPath);
  await mkdir(dir, { recursive: true });
  await assertNoSymlinkPath(dir, { leaf: "directory" });
  await assertNoSymlinkPath(destPath, { leaf: "file", allowMissing: true });
  const tmpPath = path.join(dir, `.tmp-${process.pid}-${randomUUID()}`);
  const handle = await open(
    tmpPath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(content);
    await handle.sync();
  } catch (err) {
    await handle.close().catch(() => {});
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
  await handle.close();
  try {
    await renameWithWindowsRetry(tmpPath, destPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

function computePersistentSealPayload(params: {
  readonly keyId: string;
  readonly projectId: string;
  readonly evidenceId: string;
  readonly cacheKey: string;
  readonly evidenceDigest: string;
  readonly payloadSha256: string;
  readonly provenance: VerificationEvidenceProvenance;
}): string {
  return sha256Hex(
    canonicalJson({
      schemaVersion: 1,
      keyId: params.keyId,
      projectId: params.projectId,
      evidenceId: params.evidenceId,
      cacheKey: params.cacheKey,
      evidenceDigest: params.evidenceDigest,
      payloadSha256: params.payloadSha256,
      provenance: params.provenance,
    }),
  );
}

export interface CasVerificationEvidenceStoreOptions {
  readonly store?: Pick<LocalCasStore, "storeRoot" | "blobsDir" | "evidenceDir">;
  readonly storeRoot?: string;
  readonly projectId: string;
}

/**
 * Production CAS-backed persistent signed verification evidence store.
 *
 * - Stores immutable canonical evidence bytes in `<storeRoot>/blobs/<payloadSha256>`
 * - Persists a deterministically formatted, project-scoped HMAC-signed envelope at
 *   `<storeRoot>/evidence/verification/<evidenceId>.json` plus a cache-key lookup index
 * - Verifies exact byte formatting, CAS blob digest, provenance match, persistent HMAC seal,
 *   and structural integrity on reload across fresh/restarted host processes (rejecting even
 *   a 1-byte tamper in either the envelope or CAS blob!).
 */
export class CasVerificationEvidenceStore implements VerificationEvidencePersistenceAdapter {
  readonly storeRoot: string;
  readonly blobsDir: string;
  readonly verificationDir: string;
  readonly byCacheKeyDir: string;
  readonly projectId: string;

  constructor(options: CasVerificationEvidenceStoreOptions) {
    const root = options.store?.storeRoot ?? options.storeRoot;
    if (!root) {
      throw new Error("CasVerificationEvidenceStore requires either store or storeRoot");
    }
    this.storeRoot = path.resolve(root);
    this.blobsDir = options.store?.blobsDir ?? path.join(this.storeRoot, "blobs");
    this.verificationDir = path.join(
      options.store?.evidenceDir ?? path.join(this.storeRoot, "evidence"),
      "verification",
    );
    this.byCacheKeyDir = path.join(this.verificationDir, "by-cache-key");
    this.projectId = options.projectId;
  }

  getEnvelopePath(evidenceId: string): string {
    if (!isValidSha256Hex(evidenceId)) {
      throw new Error(`Invalid verification evidenceId: ${evidenceId}`);
    }
    return path.join(this.verificationDir, `${evidenceId}.json`);
  }

  getBlobPath(payloadSha256: string): string {
    if (!isValidSha256Hex(payloadSha256)) {
      throw new Error(`Invalid payloadSha256: ${payloadSha256}`);
    }
    return path.join(this.blobsDir, payloadSha256);
  }

  async saveEvidence(
    record: VerificationEvidenceRecord,
    metadata?: { readonly driverVersion?: string },
  ): Promise<PersistedEvidenceSaveResult> {
    const integrity = verifyEvidenceIntegrity(record);
    if (!integrity.valid) {
      throw new Error(`Refusing to persist invalid verification evidence: ${integrity.reason ?? "invalid"}`);
    }
    if (record.keyInput.projectId !== this.projectId) {
      throw new Error(
        `Cross-project verification evidence rejected: expected "${this.projectId}", got "${record.keyInput.projectId}"`,
      );
    }

    const persistentKey = await loadOrCreatePersistentEvidenceSigningKey(this.storeRoot);
    const canonicalRecordText = canonicalJson(record);
    const payloadSha256 = sha256Hex(canonicalRecordText);
    const blobPath = this.getBlobPath(payloadSha256);

    await mkdir(this.blobsDir, { recursive: true });
    await assertNoSymlinkPath(this.blobsDir, { leaf: "directory" });
    let blobExists = false;
    try {
      const existingBlob = await readRegularFileBounded(blobPath, MAX_EVIDENCE_ENVELOPE_BYTES);
      if (sha256Hex(existingBlob) !== payloadSha256) {
        throw new Error(`Existing CAS blob ${payloadSha256} failed integrity verification`);
      }
      blobExists = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }
    if (!blobExists) {
      await writeAtomicSymlinkSafe(blobPath, Buffer.from(canonicalRecordText, "utf8"));
    }

    const provenance: VerificationEvidenceProvenance = VerificationEvidenceProvenanceSchema.parse({
      documentHash: record.keyInput.documentHash,
      codeHash: record.keyInput.codeHash,
      runtimePackVersion: record.keyInput.runtimePackVersion,
      assetSetHash: record.keyInput.assetSetHash,
      ...(record.keyInput.artifactDigest !== undefined
        ? { artifactDigest: record.keyInput.artifactDigest }
        : {}),
      ...(record.keyInput.requirementVersion !== undefined
        ? { requirementVersion: record.keyInput.requirementVersion }
        : {}),
      ...(record.keyInput.compilationReceiptId !== undefined
        ? { compilationReceiptId: record.keyInput.compilationReceiptId }
        : {}),
      driverKind: record.driverKind,
      driverVersion: metadata?.driverVersion ?? `${record.driverKind}@persisted`,
      testVersion: record.keyInput.testVersion,
      environmentProfile: structuredClone(record.keyInput.environmentProfile),
      savedAt: new Date().toISOString(),
    });

    const sealInput = computePersistentSealPayload({
      keyId: persistentKey.keyId,
      projectId: this.projectId,
      evidenceId: record.evidenceId,
      cacheKey: record.cacheKey,
      evidenceDigest: record.evidenceDigest,
      payloadSha256,
      provenance,
    });
    const persistentSeal = sealVerificationEvidence(sealInput, persistentKey.key);

    const envelope: CasPersistedVerificationEvidenceEnvelope =
      CasPersistedVerificationEvidenceEnvelopeSchema.parse({
        schemaVersion: 1,
        projectId: this.projectId,
        evidenceId: record.evidenceId,
        cacheKey: record.cacheKey,
        evidenceDigest: record.evidenceDigest,
        payloadSha256,
        keyId: persistentKey.keyId,
        provenance,
        record: structuredClone(record),
        persistentSeal,
      });

    const filePath = this.getEnvelopePath(record.evidenceId);
    const serialized = `${JSON.stringify(envelope, null, 2)}\n`;
    await writeAtomicSymlinkSafe(filePath, serialized);

    const cacheIndexPath = path.join(this.byCacheKeyDir, `${record.cacheKey}.json`);
    const cacheIndexJson = `${JSON.stringify(
      { schemaVersion: 1, projectId: this.projectId, cacheKey: record.cacheKey, evidenceId: record.evidenceId },
      null,
      2,
    )}\n`;
    await writeAtomicSymlinkSafe(cacheIndexPath, cacheIndexJson);

    return {
      filePath,
      blobPath,
      cacheIndexPath,
      payloadSha256,
      persistentSeal,
      keyId: persistentKey.keyId,
      envelope,
    };
  }

  async loadAndVerifyEvidence(evidenceId: string): Promise<PersistedEvidenceLoadResult> {
    if (!isValidSha256Hex(evidenceId)) {
      return { valid: false, reason: "Invalid evidenceId format" };
    }
    const filePath = this.getEnvelopePath(evidenceId);
    let rawBuf: Buffer;
    try {
      await assertNoSymlinkPath(filePath, { leaf: "file" });
      rawBuf = await readRegularFileBounded(filePath, MAX_EVIDENCE_ENVELOPE_BYTES);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { valid: false, reason: "not_found" };
      }
      return {
        valid: false,
        reason: `Failed to read persisted evidence: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const rawText = rawBuf.toString("utf8");
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      return { valid: false, reason: "Persisted evidence envelope is not valid JSON (possible tampering)" };
    }

    const parsedEnvelope = CasPersistedVerificationEvidenceEnvelopeSchema.safeParse(parsedJson);
    if (!parsedEnvelope.success) {
      return {
        valid: false,
        reason: `Persisted evidence schema validation failed: ${parsedEnvelope.error.issues.map((i) => i.message).join("; ")}`,
      };
    }
    const envelope = parsedEnvelope.data;

    // Exact serialized-byte comparison ensures even a 1-byte tamper anywhere in the file (including whitespace) is rejected.
    const expectedText = `${JSON.stringify(envelope, null, 2)}\n`;
    if (!rawBuf.equals(Buffer.from(expectedText, "utf8"))) {
      return { valid: false, reason: "Persisted evidence envelope byte mismatch: file was tampered with" };
    }

    if (envelope.projectId !== this.projectId || envelope.record.keyInput.projectId !== this.projectId) {
      return { valid: false, reason: "Persisted evidence projectId mismatch" };
    }
    if (
      envelope.evidenceId !== evidenceId ||
      envelope.record.evidenceId !== evidenceId ||
      envelope.cacheKey !== envelope.record.cacheKey ||
      envelope.evidenceDigest !== envelope.record.evidenceDigest
    ) {
      return { valid: false, reason: "Persisted evidence header fields mismatch embedded record" };
    }

    // Verify provenance matches record keyInput fields
    const ki = envelope.record.keyInput;
    const prov = envelope.provenance;
    if (
      prov.documentHash !== ki.documentHash ||
      prov.codeHash !== ki.codeHash ||
      prov.runtimePackVersion !== ki.runtimePackVersion ||
      prov.assetSetHash !== ki.assetSetHash ||
      prov.artifactDigest !== ki.artifactDigest ||
      prov.requirementVersion !== ki.requirementVersion ||
      prov.compilationReceiptId !== ki.compilationReceiptId ||
      prov.driverKind !== envelope.record.driverKind ||
      prov.testVersion !== ki.testVersion ||
      canonicalJson(prov.environmentProfile) !== canonicalJson(ki.environmentProfile)
    ) {
      return { valid: false, reason: "Persisted evidence provenance mismatches record keyInput" };
    }

    // Verify immutable CAS blob matches exact canonical record bytes
    const canonicalRecordText = canonicalJson(envelope.record);
    const recomputedPayloadSha = sha256Hex(canonicalRecordText);
    if (recomputedPayloadSha !== envelope.payloadSha256) {
      return { valid: false, reason: "Persisted evidence payloadSha256 mismatch" };
    }
    const blobPath = this.getBlobPath(envelope.payloadSha256);
    try {
      await assertNoSymlinkPath(blobPath, { leaf: "file" });
      const blobBuf = await readRegularFileBounded(blobPath, MAX_EVIDENCE_ENVELOPE_BYTES);
      if (sha256Hex(blobBuf) !== envelope.payloadSha256 || blobBuf.toString("utf8") !== canonicalRecordText) {
        return { valid: false, reason: "Persisted evidence CAS blob digest or content mismatch" };
      }
    } catch (err) {
      return {
        valid: false,
        reason: `Persisted evidence CAS blob verification failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    // Verify persistent HMAC seal using store's persistent signing key
    let persistentKey: Awaited<ReturnType<typeof loadOrCreatePersistentEvidenceSigningKey>>;
    try {
      persistentKey = await loadOrCreatePersistentEvidenceSigningKey(this.storeRoot);
    } catch (err) {
      return {
        valid: false,
        reason: `Failed to load persistent signing key: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (envelope.keyId !== persistentKey.keyId) {
      return { valid: false, reason: "Persisted evidence keyId does not match this project store's signing key" };
    }
    const sealInput = computePersistentSealPayload({
      keyId: envelope.keyId,
      projectId: envelope.projectId,
      evidenceId: envelope.evidenceId,
      cacheKey: envelope.cacheKey,
      evidenceDigest: envelope.evidenceDigest,
      payloadSha256: envelope.payloadSha256,
      provenance: envelope.provenance,
    });
    if (!isVerificationEvidenceSealValid(sealInput, envelope.persistentSeal, persistentKey.key)) {
      return { valid: false, reason: "Persisted evidence persistentSeal invalid (forged or tampered)" };
    }

    // Verify full structural/digest consistency of embedded record
    const structural = verifyEvidenceStructuralIntegrity(envelope.record);
    if (!structural.valid) {
      return { valid: false, reason: structural.reason ?? "Structural integrity check failed" };
    }

    // Re-mint in-process HMAC seal ONLY AFTER all persistent cryptographic & CAS checks passed
    const rehydrated: VerificationEvidenceRecord = VerificationEvidenceRecordSchema.parse({
      ...envelope.record,
      evidenceSeal: sealVerificationEvidence(envelope.record.evidenceDigest),
    });

    return {
      valid: true,
      evidence: rehydrated,
      envelope,
    };
  }

  async loadVerifiedByCacheKey(cacheKey: string): Promise<PersistedEvidenceLoadResult> {
    if (!isValidSha256Hex(cacheKey)) {
      return { valid: false, reason: "Invalid cacheKey format" };
    }
    const indexPath = path.join(this.byCacheKeyDir, `${cacheKey}.json`);
    let raw: Buffer;
    try {
      await assertNoSymlinkPath(indexPath, { leaf: "file" });
      raw = await readRegularFileBounded(indexPath, 16 * 1024);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { valid: false, reason: "not_found" };
      }
      return {
        valid: false,
        reason: `Failed to read cache index: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    try {
      const idx = JSON.parse(raw.toString("utf8")) as {
        schemaVersion?: number;
        projectId?: string;
        cacheKey?: string;
        evidenceId?: string;
      };
      if (
        idx.schemaVersion !== 1 ||
        idx.projectId !== this.projectId ||
        idx.cacheKey !== cacheKey ||
        typeof idx.evidenceId !== "string" ||
        !isValidSha256Hex(idx.evidenceId)
      ) {
        return { valid: false, reason: "Corrupted cache-key evidence index" };
      }
      const loaded = await this.loadAndVerifyEvidence(idx.evidenceId);
      if (!loaded.valid || !loaded.evidence) return loaded;
      if (loaded.evidence.cacheKey !== cacheKey) {
        return { valid: false, reason: "Persisted evidence cacheKey mismatches index" };
      }
      return loaded;
    } catch {
      return { valid: false, reason: "Invalid JSON in cache-key evidence index" };
    }
  }
}

// --- Production Playwright Real-Browser VerificationDriver ---

export interface BrowserActionBinding {
  /** Real keyboard key dispatched on desktop viewport (e.g. "Space", "ArrowRight", "KeyE", "KeyR"). */
  readonly key?: string;
  /** Optional CSS selector to click (desktop) or touch-tap via CDP (mobile). */
  readonly selector?: string;
  /** Optional normalized canvas coordinates [0..1, 0..1] for touch-tap / click fallback. */
  readonly normalizedPoint?: readonly [number, number];
}

export interface PlaywrightVerificationDriverOptions {
  readonly artifact: BuiltArtifact;
  readonly startSceneId?: string;
  readonly driverVersion?: string;
  readonly browserVersion?: string;
  readonly executablePath?: string;
  readonly headless?: boolean;
  readonly requiresWebGL?: boolean;
  readonly requireHardware3D?: boolean;
  readonly bootTimeoutMs?: number;
  readonly actionBindings?: Readonly<Record<string, BrowserActionBinding>>;
  readonly bookmarksByMilestone?: Readonly<Partial<Record<VerificationMilestoneKind, Readonly<Record<string, unknown>>>>>;
  /** Optional PlaywrightPlaytestRunner pass alongside shared milestone assertions. */
  readonly playtestProfile?: PlaytestProfile;
  readonly playtestEvidenceDir?: string;
  readonly onPlaytestEvidence?: (evidence: PlaytestEvidence) => void;
}

interface InPageObservationPayload {
  readonly tick: number;
  readonly elapsedSec: number;
  readonly phase?: string;
  readonly metrics: Record<string, unknown>;
  readonly events: VerificationObservedEvent[];
  readonly paramValues?: Record<string, unknown>;
  readonly entityProps?: Record<string, Record<string, unknown>>;
  readonly assetSlots?: Record<string, Record<string, unknown>>;
}

interface PlaywrightModuleLike {
  chromium: {
    launch(options: Record<string, unknown>): Promise<{
      version(): string;
      newContext(options: Record<string, unknown>): Promise<{
        addInitScript(script: string): Promise<void>;
        route(url: string, handler: (route: { request(): { url(): string }; continue(): Promise<void>; abort(reason?: string): Promise<void> }) => Promise<void>): Promise<void>;
        routeWebSocket?(url: string, handler: (ws: { url(): string; close(): Promise<void> }) => void): Promise<void>;
        newPage(): Promise<PlaywrightPageLike>;
        newCDPSession(page: PlaywrightPageLike): Promise<{
          send(method: string, params?: Record<string, unknown>): Promise<unknown>;
          detach(): Promise<void>;
        }>;
        close(): Promise<void>;
      }>;
      close(): Promise<void>;
    }>;
  };
}

interface PlaywrightPageLike {
  on(event: string, listener: (...args: unknown[]) => void): void;
  evaluate<T = unknown>(expression: string): Promise<T>;
  goto(url: string, options?: Record<string, unknown>): Promise<unknown>;
  waitForFunction(fn: (...args: unknown[]) => unknown, arg?: unknown, options?: Record<string, unknown>): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  evaluate<R, A = undefined>(fn: ((arg: A) => R) | (() => R), arg?: A): Promise<R>;
  keyboard: {
    down(key: string): Promise<void>;
    up(key: string): Promise<void>;
    press(key: string): Promise<void>;
  };
  locator(selector: string): {
    first(): {
      isVisible(): Promise<boolean>;
      boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null>;
      click(options?: Record<string, unknown>): Promise<void>;
    };
  };
  mouse: {
    click(x: number, y: number): Promise<void>;
  };
}

interface PlaytestPackageLike extends PlaywrightModuleLike {
  resolveChromiumBinary(executablePath?: string): Promise<{ executablePath?: string; source: string }>;
  chromiumRenderingArgs(requiresWebGL: boolean, requireHardware3D?: boolean): string[];
  PlaywrightPlaytestRunner: new (opts?: { executablePath?: string; headless?: boolean }) => {
    run(params: {
      artifact: BuiltArtifact;
      profile: PlaytestProfile;
      seed: number;
      startSceneId: string;
      evidenceOutputDir: string;
      signal?: AbortSignal;
    }): Promise<PlaytestEvidence>;
  };
}

const DEFAULT_ACTION_KEYS: Readonly<Record<string, string>> = {
  act: "Space",
  action: "Space",
  primary: "Space",
  jump: "Space",
  boost: "Space",
  fire: "Space",
  steer_left: "ArrowLeft",
  left: "ArrowLeft",
  steer_right: "ArrowRight",
  right: "ArrowRight",
  up: "ArrowUp",
  down: "ArrowDown",
  wrong: "KeyX",
  error: "KeyX",
  recover: "KeyR",
  reset_run: "KeyN",
  restart: "KeyN",
};

const DUAL_VIEWPORTS = [
  { id: "desktop" as const, width: 1280, height: 720, isMobile: false, hasTouch: false },
  { id: "mobile" as const, width: 390, height: 844, isMobile: true, hasTouch: true },
] as const;

const PAGE_LEVEL_PROXY_EGRESS =
  /Blocked WebSocket\/protocol upgrade|\b(?:127\.0\.0\.1|localhost|\[::1\])\b/i;

function isSameOriginUrl(rawUrl: string, allowedOrigin: string): boolean {
  if (rawUrl.startsWith("data:") || rawUrl.startsWith("blob:") || rawUrl.startsWith("about:")) {
    return true;
  }
  try {
    return new URL(rawUrl).origin === allowedOrigin;
  } catch {
    return false;
  }
}

async function readPageObservation(page: PlaywrightPageLike): Promise<InPageObservationPayload> {
  return page.evaluate(() => {
    const win = globalThis as unknown as {
      __PRESSMAKE__?: {
        getSnapshot?: () => Record<string, unknown>;
        getEvents?: () => unknown[];
        getDiagnostics?: () => Record<string, unknown>;
      };
    };
    const hook = win.__PRESSMAKE__;
    const snap = (hook && typeof hook.getSnapshot === "function" ? hook.getSnapshot() : {}) ?? {};
    const diag = (hook && typeof hook.getDiagnostics === "function" ? hook.getDiagnostics() : {}) ?? {};
    const rawEvents =
      hook && typeof hook.getEvents === "function"
        ? hook.getEvents()
        : Array.isArray(snap.events)
          ? snap.events
          : [];
    const metricsBase =
      snap.metrics && typeof snap.metrics === "object" && !Array.isArray(snap.metrics)
        ? { ...(snap.metrics as Record<string, unknown>) }
        : {};
    for (const [k, v] of Object.entries(diag)) {
      if (!(k in metricsBase)) metricsBase[k] = v;
    }
    const tick = typeof snap.tick === "number" && Number.isFinite(snap.tick) ? Math.max(0, Math.floor(snap.tick)) : 0;
    const elapsedSec =
      typeof snap.elapsedSec === "number" && Number.isFinite(snap.elapsedSec)
        ? Math.max(0, snap.elapsedSec)
        : tick / 60;
    const events: Array<{ kind: string; tick: number; channel?: string; sourceModuleId?: string }> = [];
    for (const ev of rawEvents) {
      if (ev && typeof ev === "object" && typeof (ev as { kind?: unknown }).kind === "string") {
        const rec = ev as Record<string, unknown>;
        events.push({
          kind: String(rec.kind),
          tick: typeof rec.tick === "number" && Number.isFinite(rec.tick) ? Math.max(0, Math.floor(rec.tick)) : tick,
          ...(typeof rec.channel === "string" ? { channel: rec.channel } : {}),
          ...(typeof rec.sourceModuleId === "string" ? { sourceModuleId: rec.sourceModuleId } : {}),
        });
      }
    }
    return {
      tick,
      elapsedSec,
      ...(typeof snap.phase === "string" ? { phase: snap.phase } : {}),
      metrics: metricsBase,
      events,
      ...(snap.paramValues && typeof snap.paramValues === "object"
        ? { paramValues: snap.paramValues as Record<string, unknown> }
        : {}),
      ...(snap.entityProps && typeof snap.entityProps === "object"
        ? { entityProps: snap.entityProps as Record<string, Record<string, unknown>> }
        : {}),
      ...(snap.assetSlots && typeof snap.assetSlots === "object"
        ? { assetSlots: snap.assetSlots as Record<string, Record<string, unknown>> }
        : {}),
    };
  });
}

async function advancePageTicks(page: PlaywrightPageLike, count: number): Promise<void> {
  const advanced = await page.evaluate(async (ticks: number) => {
    const win = globalThis as unknown as {
      __PRESSMAKE__?: { step?: (n?: number) => unknown; getSnapshot?: () => { tick?: number } };
    };
    const game = win.__PRESSMAKE__;
    if (!game?.step || !game.getSnapshot) return false;
    const before = game.getSnapshot().tick;
    let remaining = ticks;
    while (remaining > 0) {
      const batch = Math.min(remaining, 240);
      await game.step(batch);
      remaining -= batch;
    }
    return typeof before === "number" && game.getSnapshot().tick === before + ticks;
  }, count);
  if (!advanced) throw new Error("Game did not acknowledge deterministic tick advancement");
}

async function dispatchRealBrowserAction(params: {
  readonly context: Awaited<ReturnType<PlaywrightModuleLike["chromium"]["launch"]>> extends {
    newContext(...args: never[]): Promise<infer C>;
  }
    ? C
    : never;
  readonly page: PlaywrightPageLike;
  readonly isMobile: boolean;
  readonly actionId: string;
  readonly binding?: BrowserActionBinding;
}): Promise<void> {
  const { context, page, isMobile, actionId, binding } = params;
  const selector = binding?.selector ?? `[data-action="${actionId}"]`;
  const loc = page.locator(selector).first();
  const visible = await loc.isVisible().catch(() => false);

  if (isMobile) {
    let tapPoint: { x: number; y: number } | null = null;
    if (visible) {
      const box = await loc.boundingBox().catch(() => null);
      if (box && box.width > 0 && box.height > 0) {
        tapPoint = { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
      }
    }
    if (!tapPoint && binding?.normalizedPoint) {
      tapPoint = {
        x: Math.round(binding.normalizedPoint[0] * 390),
        y: Math.round(binding.normalizedPoint[1] * 844),
      };
    }
    if (tapPoint) {
      const cdp = await context.newCDPSession(page);
      try {
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [{ x: tapPoint.x, y: tapPoint.y, radiusX: 10, radiusY: 10, force: 1, id: 1 }],
        });
        await page.waitForTimeout(25);
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchEnd",
          touchPoints: [],
        });
      } finally {
        await cdp.detach().catch(() => {});
      }
      return;
    }
    throw new Error(`No touch target for browser action "${actionId}"`);
  }

  // Desktop viewport: genuine keyboard press when key binding exists, else genuine mouse click
  const explicitKey = binding?.key ?? DEFAULT_ACTION_KEYS[actionId];
  if (explicitKey) {
    await page.keyboard.down(explicitKey);
    await page.waitForTimeout(20);
    await page.keyboard.up(explicitKey);
    return;
  }
  if (visible) {
    await loc.click({ timeout: 3000 });
    return;
  }
  if (binding?.normalizedPoint) {
    await page.mouse.click(
      Math.round(binding.normalizedPoint[0] * 1280),
      Math.round(binding.normalizedPoint[1] * 720),
    );
    return;
  }
  throw new Error(`No desktop binding for browser action "${actionId}"`);
}

/**
 * Production VerificationDriver adapting real sandboxed Playwright Chromium (and optionally
 * `PlaywrightPlaytestRunner`) into `VerificationScheduler` using the EXACT same
 * `SharedVerificationSuite` and `evaluateSharedMilestoneAssertions()` as pure simulation.
 *
 * - Serves pre-verified sealed artifact bytes via `startSealedArtifactServer` (strict offline CSP)
 * - Launches sandboxed Chromium blocking all non-same-origin HTTP & WebSocket egress
 * - Executes real desktop (keyboard/mouse) AND mobile (CDP touch) inputs across all applicable milestones
 * - Honestly sets `isRealTargetDevice: false` & `deviceClass: "desktop_viewport_emulation"` so
 *   Four-Layer Qualification never misclassifies desktop Chromium as real iOS/Android hardware!
 */
export function createPlaywrightVerificationDriver(
  options: PlaywrightVerificationDriverOptions,
): VerificationDriver {
  options = {
    ...options,
    artifact: structuredClone(options.artifact),
    ...(options.actionBindings ? { actionBindings: structuredClone(options.actionBindings) } : {}),
    ...(options.bookmarksByMilestone ? { bookmarksByMilestone: structuredClone(options.bookmarksByMilestone) } : {}),
  };
  const startSceneId = options.startSceneId ?? "main";
  const bootTimeoutMs = Math.max(2000, options.bootTimeoutMs ?? 12000);
  const envProfile: VerificationEnvironmentProfile = VerificationEnvironmentProfileSchema.parse({
    driverKind: "browser_playwright",
    os: process.platform,
    browserVersion: options.browserVersion ?? "playwright-chromium",
    deviceClass: "desktop_viewport_emulation",
    viewport: "desktop_and_mobile",
    renderMode: "unknown",
    gpuRenderer: "unmeasured",
    inputMode: "keyboard_mouse_and_touch",
    isRealTargetDevice: false,
  });

  const resolveBinary = async () => {
    const pkg = "@pressmake/" + "playtest";
    const playtest = (await import(pkg)) as PlaytestPackageLike;
    const resolved = await playtest.resolveChromiumBinary(options.executablePath);
    if (!resolved.executablePath) throw new Error("No Chromium binary available for browser verification");
    return { playtest, executablePath: resolved.executablePath, args: playtest.chromiumRenderingArgs(
      Boolean(options.requiresWebGL), Boolean(options.requireHardware3D),
    ) };
  };

  const executeMilestones = async (
    milestones: readonly VerificationMilestoneSpec[],
    seed: number,
    signal?: AbortSignal,
  ): Promise<readonly VerificationMilestoneObservation[]> => {
    signal?.throwIfAborted();
    // The Playwright-specific entry point owns browser loading. Desktop uses its Electron transport.
    const { playtest: playtestMod, executablePath, args: renderingArgs } = await resolveBinary();

    if (options.playtestProfile && options.playtestEvidenceDir) {
      const runner = new playtestMod.PlaywrightPlaytestRunner({
        ...(options.executablePath ? { executablePath: options.executablePath } : {}),
        headless: options.headless ?? true,
      });
      const playtestEv = await runner.run({
        artifact: options.artifact,
        profile: options.playtestProfile,
        seed,
        startSceneId,
        evidenceOutputDir: options.playtestEvidenceDir,
        ...(signal ? { signal } : {}),
      });
      options.onPlaytestEvidence?.(playtestEv);
    }

    let server: SealedArtifactServer | null = null;
    let browser: Awaited<ReturnType<PlaywrightModuleLike["chromium"]["launch"]>> | null = null;
    const onAbort = () => {
      void browser?.close().catch(() => {});
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      server = await startSealedArtifactServer(options.artifact, {
        mode: "playtest",
        ...(signal ? { signal } : {}),
      });
      signal?.throwIfAborted();

      browser = await playtestMod.chromium.launch({
        headless: options.headless ?? true,
        chromiumSandbox: true,
        executablePath,
        args: [
          "--no-first-run",
          "--no-default-browser-check",
          "--no-pings",
          "--mute-audio",
          "--disable-extensions",
          "--disable-background-timer-throttling",
          "--disable-renderer-backgrounding",
          "--disable-background-networking",
          "--disable-component-update",
          "--disable-domain-reliability",
          "--disable-sync",
          "--disable-client-side-phishing-detection",
          "--disable-preconnect",
          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
          "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
          `--proxy-server=http://127.0.0.1:${server.port}`,
          `--proxy-bypass-list=<-loopback>;127.0.0.1:${server.port}`,
          ...renderingArgs,
        ],
      });

      const allowedOrigin = new URL(server.baseUrl).origin;
      const observations: VerificationMilestoneObservation[] = [];

      for (const spec of milestones) {
        signal?.throwIfAborted();
        if (!spec.applicable) continue;

        const consoleErrors: string[] = [];
        const pageErrors: string[] = [];
        const missingAssets: string[] = [];
        let offlineBlocked = false;
        let primaryObs: InPageObservationPayload | null = null;
        let idleMetrics: Record<string, unknown> | undefined;
        let mobileObservation: VerificationMilestoneObservation | undefined;
        let viewportCountOk = 0;

        for (const vp of DUAL_VIEWPORTS) {
          signal?.throwIfAborted();
          const context = await browser.newContext({
            viewport: { width: vp.width, height: vp.height },
            isMobile: vp.isMobile,
            hasTouch: vp.hasTouch,
            deviceScaleFactor: vp.isMobile ? 2 : 1,
            serviceWorkers: "block",
          });
          await context.addInitScript(IN_PAGE_INSTALL_DELIVERY_HEALTH_PROBE_FN);
          await context.route("**/*", async (route) => {
            const reqUrl = route.request().url();
            if (isSameOriginUrl(reqUrl, allowedOrigin)) {
              await route.continue();
            } else {
              offlineBlocked = true;
              consoleErrors.push(`[${vp.id}] blocked external request: ${reqUrl}`);
              await route.abort("blockedbyclient");
            }
          });
          if (typeof context.routeWebSocket === "function") {
            await context.routeWebSocket("**/*", (ws) => {
              if (!isSameOriginUrl(ws.url(), allowedOrigin)) {
                offlineBlocked = true;
                consoleErrors.push(`[${vp.id}] blocked external websocket: ${ws.url()}`);
                void ws.close().catch(() => {});
              }
            });
          }

          try {
            const runSinglePass = async (replayEvents: boolean): Promise<InPageObservationPayload> => {
              const page = await context.newPage();
              page.on("console", (msg: unknown) => {
                const m = msg as { type?: () => string; text?: () => string };
                if (typeof m.type === "function" && m.type() === "error") {
                  consoleErrors.push(`[${vp.id}] ${typeof m.text === "function" ? m.text() : "console.error"}`);
                }
              });
              page.on("pageerror", (err: unknown) => {
                pageErrors.push(
                  `[${vp.id}] ${err instanceof Error ? err.message : String(err)}`,
                );
              });
              page.on("response", (res: unknown) => {
                const r = res as { status?: () => number; url?: () => string };
                if (typeof r.status === "function" && r.status() >= 400) {
                  const resUrl = typeof r.url === "function" ? r.url() : "unknown";
                  missingAssets.push(`[${vp.id}] HTTP ${r.status()} ${resUrl}`);
                }
              });

              const scene = spec.sceneId ?? startSceneId;
              const navUrl = `${server!.baseUrl}/?seed=${seed}&scene=${encodeURIComponent(scene)}`;
              await page.goto(navUrl, { waitUntil: "domcontentloaded", timeout: bootTimeoutMs });
              await page.waitForFunction(
                async () => {
                  const win = globalThis as unknown as {
                    __PRESSMAKE__?: { isReady?: () => boolean | Promise<boolean>; getSnapshot?: () => unknown };
                  };
                  const hook = win.__PRESSMAKE__;
                  if (!hook || typeof hook.getSnapshot !== "function") return false;
                  if (typeof hook.isReady === "function" && !(await hook.isReady())) return false;
                  return true;
                },
                undefined,
                { timeout: bootTimeoutMs },
              );
              await page.evaluate(() => {
                const host = globalThis as unknown as { __PRESSMAKE__?: { beginDeterministicVerification?: () => void } };
                host.__PRESSMAKE__?.beginDeterministicVerification?.();
              });

              // Optional bookmark restore before milestone inputs
              const bookmarkPayload = options.bookmarksByMilestone?.[spec.milestone];
              if (spec.bookmarkId && bookmarkPayload?.bookmarkId !== spec.bookmarkId) {
                throw new Error(`Missing browser bookmark "${spec.bookmarkId}"`);
              }
              if (bookmarkPayload) {
                await page.evaluate(async (bm: Record<string, unknown>) => {
                  const win = globalThis as unknown as {
                    __PRESSMAKE__?: { restoreBookmark?: (payload: Record<string, unknown>) => unknown; getSnapshot?: () => { tick?: number } };
                  };
                  const game = win.__PRESSMAKE__;
                  if (!game?.restoreBookmark || !Number.isSafeInteger(bm.tick)) throw new Error("Browser bookmark restore is unavailable");
                  if (await game.restoreBookmark(bm) === false || game.getSnapshot?.().tick !== bm.tick) {
                    throw new Error("Browser bookmark restore failed");
                  }
                }, bookmarkPayload as Record<string, unknown>);
              }

              const sortedEvents = replayEvents
                ? [...spec.actionTrace.events].sort((a, b) => a.tick - b.tick)
                : [];
              const uiAudit = replayEvents ? createReplayUiLayoutAudit({
                viewport: vp.id,
                artifactDigestHex: options.artifact.artifactDigestHex,
                evaluate: script => page.evaluate(script),
                ...(signal ? { signal } : {}),
              }) : undefined;
              const startTick = (await readPageObservation(page)).tick;
              const endTick = startTick + spec.actionTrace.totalTicks;
              let currentTick = startTick;
              let inputExercised = false;
              const sampleMidpoint = spec.actionTrace.totalTicks >= UI_LAYOUT_AUDIT_DEFAULTS.minCanvasTickSpan && await uiAudit?.sampleCanvas(false)
                ? startTick + Math.floor(spec.actionTrace.totalTicks / 2)
                : undefined;
              const advanceTo = async (target: number) => {
                if (sampleMidpoint !== undefined && currentTick < sampleMidpoint && sampleMidpoint <= target) {
                  await advancePageTicks(page, sampleMidpoint - currentTick);
                  currentTick = sampleMidpoint;
                  await uiAudit?.sampleCanvas(inputExercised);
                }
                if (target > currentTick) {
                  await advancePageTicks(page, target - currentTick);
                  currentTick = target;
                }
              };
              for (const ev of sortedEvents) {
                if (ev.tick <= startTick || ev.tick > endTick || ev.released || ev.value !== 1) {
                  throw new Error(`Unsupported browser action or action outside replay window: "${ev.actionId}" at tick ${ev.tick}`);
                }
                await advanceTo(ev.tick - 1);
                const binding = options.actionBindings?.[ev.actionId];
                await dispatchRealBrowserAction({
                  context,
                  page,
                  isMobile: vp.isMobile,
                  actionId: ev.actionId,
                  ...(binding ? { binding } : {}),
                });
                inputExercised = true;
              }

              await advanceTo(endTick);
              const final = await readPageObservation(page);
              if (!uiAudit) return final;
              await uiAudit.sampleCanvas(inputExercised);
              return uiAudit.finish(final, pageErrors);
            };

            const baseline = spec.assertions.some((a) => a.operator === "changed_from_idle") ? await runSinglePass(false) : undefined;
            const obs = await runSinglePass(true);
            viewportCountOk += 1;
            const existingPrimary = primaryObs as InPageObservationPayload | null;
            if (vp.id === "desktop") {
              primaryObs = obs;
              idleMetrics = baseline?.metrics;
            } else if (existingPrimary) {
              mobileObservation = { ...obs, driverKind: "browser_playwright", milestone: spec.milestone,
                ...(baseline ? { idleMetrics: baseline.metrics } : {}) };
              const hints = rankAndCapUiLayoutFixHints([
                ...(existingPrimary.metrics.uiLayoutFixHints as UiLayoutAuditIssue[] | undefined ?? []),
                ...(obs.metrics.uiLayoutFixHints as UiLayoutAuditIssue[] | undefined ?? []),
              ]);
              // Record mobile viewport verification metrics alongside desktop observations
              primaryObs = {
                ...existingPrimary,
                metrics: {
                  ...existingPrimary.metrics,
                  mobileViewportVerified: true,
                  mobileTick: obs.tick,
                  mobileMetrics: obs.metrics,
                  viewportsVerified: viewportCountOk,
                  ...(hints.length ? { uiLayoutFixHints: hints, uiLayoutRepairGuidance: UI_LAYOUT_REPAIR_GUARDRAIL } : {}),
                },
              };
            }
          } finally {
            await context.close().catch(() => {});
          }
        }

        const blockedProxyEgress = server
          .getBlockedEgress()
          .filter((entry) => PAGE_LEVEL_PROXY_EGRESS.test(entry));
        if (blockedProxyEgress.length > 0) {
          offlineBlocked = true;
          for (const entry of blockedProxyEgress) {
            consoleErrors.push(`[egress-proxy] ${entry}`);
          }
        }

        const obsData = primaryObs ?? {
          tick: 0,
          elapsedSec: 0,
          metrics: {},
          events: [],
        };

        observations.push({
          driverKind: "browser_playwright",
          milestone: spec.milestone,
          tick: obsData.tick,
          elapsedSec: obsData.elapsedSec,
          ...(obsData.phase ? { phase: obsData.phase } : {}),
          metrics: obsData.metrics,
          ...(idleMetrics ? { idleMetrics } : {}),
          events: obsData.events,
          ...(obsData.paramValues ? { paramValues: obsData.paramValues } : {}),
          ...(obsData.entityProps ? { entityProps: obsData.entityProps } : {}),
          ...(obsData.assetSlots ? { assetSlots: obsData.assetSlots } : {}),
          ...(consoleErrors.length > 0 ? { consoleErrors } : {}),
          ...(pageErrors.length > 0 ? { pageErrors } : {}),
          ...(missingAssets.length > 0 ? { missingAssets } : {}),
          ...(offlineBlocked ? { offlineBlocked: true } : {}),
          ...(mobileObservation ? { mobileObservation } : {}),
        });
      }

      return observations;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      await browser?.close().catch(() => {});
      await server?.close().catch(() => {});
    }
  };

  return {
    driverKind: "browser_playwright",
    artifactDigest: options.artifact.artifactDigestHex,
    driverVersion: options.driverVersion ?? "playwright-chromium-adapter@3.4.0",
    environmentProfile: envProfile,
    async resolveEnvironmentProfile(signal) {
      const { executablePath, args } = await resolveBinary();
      const { sha256Hex: digest } = await sha256FileStreaming(executablePath, signal);
      return VerificationEnvironmentProfileSchema.parse({
        ...envProfile,
        browserVersion: `chromium-binary@${digest}`,
        gpuRenderer: `unmeasured;${sha256Hex(canonicalJson({ args, arch: process.arch, headless: options.headless ?? true }))}`,
      });
    },
    prepareRun(milestones) {
      const bmDigest = sha256Hex(
        canonicalJson({
          artifactDigestHex: options.artifact.artifactDigestHex,
          startSceneId,
          actionBindings: options.actionBindings ?? null,
          bookmarks: milestones.map((m) => [m.milestone, options.bookmarksByMilestone?.[m.milestone] ?? null]),
        }),
      );
      return {
        bookmarkDigest: bmDigest,
        async runMilestones(input) {
          return executeMilestones(input.milestones, input.seed, input.signal);
        },
      };
    },
    async runMilestones(input) {
      return executeMilestones(input.milestones, input.seed, input.signal);
    },
  };
}
