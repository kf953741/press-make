import { DatabaseSync } from "node:sqlite";
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  AssetCandidateSchema,
  DesignConstraintsSchema,
  GameplayModeSchema,
  LookPresetIdSchema,
  MOBILE_LANDSCAPE_VIEWPORT_PRESET,
  PLAYTEST_SUITE_VERSION,
  PlaytestEvidenceSchema,
  RevisionRecordSchema,
  SceneAuditPolicySchema,
  SessionSnapshotSchema,
  TurnCommandSchema,
  WorldThemeIdSchema,
  canonicalJson,
  evaluatePromotionGate,
  assertSafeRelativePosixPath,
  resolveCanonicalUiCraftReport,
  resolveFastSmokeViewport,
  type AssetCandidate,
  type AttemptRecord,
  type ChatHistoryItem,
  type CostLedgerEntry,
  type DesignConstraints,
  type EngineId,
  type FailedCandidateBaseline,
  type LookPresetId,
  type PlaytestEvidence,
  type PlaytestProfile,
  type ProjectMeta,
  type ProjectPointers,
  type RevisionRecord,
  type SceneAuditPolicy,
  type ServingProfile,
  type SessionSnapshot,
  type TurnCommand,
  type TurnStatus,
  type WorldThemeId,
} from "@pressmake/protocol";
import { computeCanonicalFingerprint, decodeStandardPngRgba, sha256Hex } from "@pressmake/protocol/node";
import { extractChatHistoryFromSnapshot } from "./chat-history.js";
import {
  sanitizeCreatorDisplayText,
  sanitizeSessionSnapshotVisibleText,
  sanitizeVisibleChatItems,
} from "./chat-sanitize.js";
import { isProcessAlive } from "./lock.js";
import {
  CREATOR_REPORTING_PROMPT_BLOCK,
  buildCreatorReportingPromptBlock,
} from "./prompt-budget.js";
import { assertLocalNonNetworkRoot, assertNoSymlinkPathSync } from "./sandbox.js";
import {
  DEFAULT_MAX_CONSECUTIVE_FAST_TWEAKS,
  DEFAULT_MAX_CUMULATIVE_FAST_FILES,
  MAX_FAST_TWEAK_CHANGED_FILES,
  isFastTrackSourceFile,
} from "./track-classifier.js";
import { listChangedSourceEntries, openSourceSnapshotForCommit, readBoundedCasFileSync } from "./store.js";

export * from "./chat-sanitize.js";
export { CREATOR_REPORTING_PROMPT_BLOCK, buildCreatorReportingPromptBlock };

const LIVE_CHAT_REVISION = -1;

export interface ProjectPrepareOriginalTelemetryLink {
  preparationId: string;
  projectId: string;
  requestId: string;
  operationId: string;
  firstAttemptId?: string;
  providerKind?: string;
  provider?: string;
  modelId?: string;
  status: string;
  errorCategory?: string;
  totalDurationMs: number;
  stageTimings: Record<string, number>;
  startedAtUtc: string;
  finishedAtUtc?: string;
  linkedAtUtc: string;
}

function alignSnapshotRevision(snapshot: SessionSnapshot, revision: number): SessionSnapshot {
  if (snapshot.adapterKind !== "codex-cli" && snapshot.adapterKind !== "acp-cli") return snapshot;
  try {
    const payload = JSON.parse(snapshot.payloadJson);
    if (payload && typeof payload === "object" && !Array.isArray(payload) && payload.revision !== revision) {
      return { ...snapshot, payloadJson: JSON.stringify({ ...payload, revision }) };
    }
  } catch {
    // Older snapshots with an unreadable payload still retain their CLI thread ID.
  }
  return snapshot;
}

export class LedgerConflictError extends Error {
  readonly code = "CAS_CONFLICT" as const;
  constructor(message: string) {
    super(message);
    this.name = "LedgerConflictError";
  }
}

export class PromotionGateError extends Error {
  readonly code = "PROMOTION_GATE_FAILED" as const;
  constructor(message: string) {
    super(message);
    this.name = "PromotionGateError";
  }
}

export class DuplicateCommandError extends Error {
  readonly code = "DUPLICATE_COMMAND" as const;
  constructor(readonly commandId: string, readonly existingAttempt: AttemptRecord) {
    super(`Command already processed or in flight: ${commandId}`);
    this.name = "DuplicateCommandError";
  }
}

export class CommandPayloadMismatchError extends Error {
  readonly code = "COMMAND_PAYLOAD_MISMATCH" as const;
  constructor(readonly commandId: string) {
    super(`Command ID "${commandId}" was reused with a different payload fingerprint`);
    this.name = "CommandPayloadMismatchError";
  }
}

function stripUndefinedForJson<T>(val: T): unknown {
  return JSON.parse(JSON.stringify(val));
}

export function fingerprintTurnCommand(command: TurnCommand): string {
  const { createdAt: _c, expiresAt: _e, ...semantic } = command;
  return computeCanonicalFingerprint(stripUndefinedForJson(semantic));
}

export interface ProjectSyncState {
  projectId: string;
  previewRev: number | null;
  casVersion: number;
  syncedCasVersion: number;
  pendingSyncSourceRev: string | null;
  activeAttemptId: string | null;
  activeOwnerPid: number | null;
  workerEpoch: number;
  baselineSourceRev: string | null;
  baselineSessionSnapshot: SessionSnapshot | null;
}

export interface ProjectPlaytestPolicy {
  profile: PlaytestProfile;
  expectedSuiteVersion: string;
}

export interface FightingUiCraftBinding {
  readonly fighterIds: readonly [string, string];
  readonly defenderHudId: string;
  readonly defenderHpMetric: string;
}

const BINDING_ID_CONTROL_RE = /[\0-\x1f\x7f]/;

function hasFightingUiBinding(profile: PlaytestProfile): boolean {
  return profile.uiCraftProfile === "fighting-ui-v1" || profile.fighterUiEvidence !== undefined;
}

function validateFightingBindingToken(raw: string, label: string): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value || value.length > 120 || BINDING_ID_CONTROL_RE.test(value)) {
    throw new PromotionGateError(`Invalid fighting UI binding ${label}: must be a non-empty identifier (<=120 chars)`);
  }
  return value;
}

export function normalizeFightingUiCraftBinding(binding: FightingUiCraftBinding): FightingUiCraftBinding {
  if (!binding || !Array.isArray(binding.fighterIds) || binding.fighterIds.length !== 2) {
    throw new PromotionGateError("Invalid fighting UI binding: fighterIds must contain exactly two actor IDs");
  }
  const fighterA = validateFightingBindingToken(binding.fighterIds[0]!, "fighterIds[0]");
  const fighterB = validateFightingBindingToken(binding.fighterIds[1]!, "fighterIds[1]");
  if (fighterA === fighterB) {
    throw new PromotionGateError(`Invalid fighting UI binding: fighterIds must be two distinct actor IDs (got "${fighterA}")`);
  }
  return {
    fighterIds: [fighterA, fighterB],
    defenderHudId: validateFightingBindingToken(binding.defenderHudId, "defenderHudId"),
    defenderHpMetric: validateFightingBindingToken(binding.defenderHpMetric, "defenderHpMetric"),
  };
}

/**
 * Deterministically merges the strict `fighting-ui-v1` policy, explicit actor/HUD/HP bindings,
 * and standard `mobile-landscape` viewport (when missing) onto an existing trusted PlaytestProfile
 * while preserving every existing gate and verifying all 3 required viewports.
 */
export function mergeFightingUiCraftProfile(
  baseProfile: PlaytestProfile,
  binding: FightingUiCraftBinding,
): PlaytestProfile {
  const normalizedBinding = normalizeFightingUiCraftBinding(binding);
  const explicitBase = withExplicitGameplayMode(baseProfile);
  if (explicitBase.allowSmokePromotion) {
    throw new PromotionGateError("Cannot bind fighting-ui-v1 onto a smoke-promotion-enabled PlaytestProfile");
  }
  if (!explicitBase.requiresPressMakeHook) {
    throw new PromotionGateError("fighting-ui-v1 requires requiresPressMakeHook=true on the trusted PlaytestProfile");
  }
  const seenIds = new Set<string>();
  const nextViewports = explicitBase.viewports.map((vp) => {
    if (seenIds.has(vp.id)) {
      throw new PromotionGateError(`Duplicate viewport "${vp.id}" in PlaytestProfile`);
    }
    if (!Number.isInteger(vp.width) || vp.width <= 0 || !Number.isInteger(vp.height) || vp.height <= 0) {
      throw new PromotionGateError(`Invalid viewport dimensions on "${vp.id}"`);
    }
    seenIds.add(vp.id);
    return { ...vp };
  });
  if (!seenIds.has("mobile-landscape")) {
    nextViewports.push({ ...MOBILE_LANDSCAPE_VIEWPORT_PRESET });
    seenIds.add("mobile-landscape");
  }
  for (const requiredId of ["desktop", "mobile", "mobile-landscape"] as const) {
    const vp = nextViewports.find((entry) => entry.id === requiredId);
    if (!vp) {
      throw new PromotionGateError(`fighting-ui-v1 requires viewport "${requiredId}" on the trusted PlaytestProfile`);
    }
    if ((requiredId === "mobile" || requiredId === "mobile-landscape") && (!vp.isMobile || !vp.hasTouch)) {
      throw new PromotionGateError(`fighting-ui-v1 requires touch mobile capabilities on viewport "${requiredId}"`);
    }
    if ((requiredId === "mobile" && vp.width >= vp.height) ||
        (requiredId === "mobile-landscape" && vp.width <= vp.height)) {
      throw new PromotionGateError(`fighting-ui-v1 requires the correct orientation on viewport "${requiredId}"`);
    }
  }
  return {
    ...explicitBase,
    viewports: nextViewports,
    uiCraftProfile: "fighting-ui-v1",
    fighterUiEvidence: {
      fighterIds: [normalizedBinding.fighterIds[0], normalizedBinding.fighterIds[1]],
      defenderHudId: normalizedBinding.defenderHudId,
      defenderHpMetric: normalizedBinding.defenderHpMetric,
    },
  };
}

export interface FastTrackDriftStatus {
  hasVerifiedAncestor: boolean;
  lastFullRevision: number | null;
  lastFullSourceRev: string | null;
  consecutiveFastTweaks: number;
}

export function buildPlaytestProfileWithDesignProbes(
  profile: PlaytestProfile,
  design?: Pick<DesignConstraints, "experienceProbe" | "regressionProbes" | "terminalPlaytest"> | null,
): PlaytestProfile {
  const regressionProbes = design?.regressionProbes?.length ? design.regressionProbes : undefined;
  const designTerminal = design?.terminalPlaytest;
  // The candidate can supply a contract when the engine has no bound finite policy.
  const terminalPlaytest = profile.terminalPlaytest?.kind === "finite" ? profile.terminalPlaytest : designTerminal;
  if (!design?.experienceProbe && !regressionProbes && !terminalPlaytest) return profile;
  return {
    ...profile,
    ...(design?.experienceProbe ? { experienceProbe: design.experienceProbe } : {}),
    ...(regressionProbes ? { regressionProbes } : {}),
    ...(terminalPlaytest ? { terminalPlaytest } : {}),
  };
}

export function canReuseParentEvidenceForDesignProbes(
  candidate?: Pick<DesignConstraints, "experienceProbe" | "regressionProbes" | "terminalPlaytest"> | null,
  baseline?: Pick<DesignConstraints, "experienceProbe" | "regressionProbes" | "terminalPlaytest"> | null,
): boolean {
  return (
    canonicalJson(candidate?.experienceProbe ?? null) === canonicalJson(baseline?.experienceProbe ?? null) &&
    canonicalJson(candidate?.regressionProbes ?? []) === canonicalJson(baseline?.regressionProbes ?? []) &&
    canonicalJson(candidate?.terminalPlaytest ?? null) === canonicalJson(baseline?.terminalPlaytest ?? null)
  );
}

function isSafePolicySuiteUpgrade(fromSuite: string, toSuite: string): boolean {
  return fromSuite === "1.0.0" && toSuite === "1.1.0";
}

function readCommitDesign(snapshot: ReturnType<typeof openSourceSnapshotForCommit>): DesignConstraints | null {
  const raw = snapshot.readFile("design-constraints.json");
  return raw === undefined ? null : DesignConstraintsSchema.parse(JSON.parse(raw));
}

function readCommitGameplayMode(snapshot: ReturnType<typeof openSourceSnapshotForCommit>) {
  const raw = snapshot.readFile("src/config.json");
  return raw === undefined ? undefined : GameplayModeSchema.safeParse(JSON.parse(raw)?.playtestMode).data;
}

function withExplicitGameplayMode(profile: PlaytestProfile): PlaytestProfile {
  return { ...profile, gameplayMode: profile.gameplayMode ?? "action" };
}

export function computeProjectPolicyHash(policy: ProjectPlaytestPolicy): string {
  return sha256Hex(
    canonicalJson(
      stripUndefinedForJson({
        expectedSuiteVersion: policy.expectedSuiteVersion,
        profile: withExplicitGameplayMode(policy.profile),
      }),
    ),
  );
}

function isMonotonicInitialBlankPolicyUpgrade(
  current: ProjectPlaytestPolicy,
  next: ProjectPlaytestPolicy,
): boolean {
  const { profile: from } = current;
  const { profile: to } = next;
  if (
    current.expectedSuiteVersion !== next.expectedSuiteVersion ||
    from.engineId !== to.engineId ||
    from.skeletonId !== "blank" ||
    to.skeletonId !== "blank" ||
    from.lookPreset !== undefined ||
    from.sceneAuditPolicy !== undefined ||
    (from.requiresWebGL && !to.requiresWebGL) ||
    (from.requiresPressMakeHook && !to.requiresPressMakeHook) ||
    (from.requireHardware3D && !to.requireHardware3D) ||
    (from.requiresAnimatedRig && !to.requiresAnimatedRig) ||
    (from.requiresSurfaceTrails && !to.requiresSurfaceTrails) ||
    (from.requireAudioResponse && !to.requireAudioResponse) ||
    (from.actorContact !== undefined && from.actorContact !== to.actorContact) ||
    (!from.allowSmokePromotion && to.allowSmokePromotion) ||
    to.bootTimeoutMs > from.bootTimeoutMs ||
    from.defaultSeed !== to.defaultSeed ||
    from.defaultSceneId !== to.defaultSceneId ||
    (from.gameplayMode ?? "action") !== (to.gameplayMode ?? "action")
  ) {
    return false;
  }
  const fromWaivers = new Set(from.waivedConsolePatterns);
  const toWaivers = new Set(to.waivedConsolePatterns);
  if ([...toWaivers].some((waiver) => !fromWaivers.has(waiver))) return false;
  const fromAssertions = new Set(from.mandatoryAssertions);
  const toAssertions = new Set(to.mandatoryAssertions);
  if ([...fromAssertions].some((assertion) => !toAssertions.has(assertion))) return false;
  const nextViewports = new Map(to.viewports.map((viewport) => [viewport.id, viewport]));
  if (nextViewports.size !== to.viewports.length) return false;
  for (const previous of from.viewports) {
    const proposed = nextViewports.get(previous.id);
    if (
      !proposed ||
      previous.width !== proposed.width ||
      previous.height !== proposed.height ||
      (previous.isMobile && !proposed.isMobile) ||
      (previous.hasTouch && !proposed.hasTouch)
    ) {
      return false;
    }
  }
  return true;
}

export function isMonotonicGodotUpgrade(
  current: ProjectPlaytestPolicy,
  next: ProjectPlaytestPolicy,
): boolean {
  const { profile: from } = current;
  const { profile: to } = next;
  if (
    current.expectedSuiteVersion !== next.expectedSuiteVersion ||
    hasFightingUiBinding(from) || hasFightingUiBinding(to) ||
    from.engineId !== "godot-4" || to.engineId !== "godot-4" ||
    (from.requiresWebGL && !to.requiresWebGL) ||
    (from.requiresPressMakeHook && !to.requiresPressMakeHook) ||
    (!from.allowSmokePromotion && to.allowSmokePromotion) ||
    to.bootTimeoutMs > from.bootTimeoutMs ||
    from.defaultSeed !== to.defaultSeed ||
    (from.defaultSceneId !== to.defaultSceneId &&
      !(from.defaultSceneId === "main" && to.defaultSceneId === "lantern-main")) ||
    (from.gameplayMode ?? "action") !== (to.gameplayMode ?? "action")
  ) return false;

  const fromWaivers = new Set(from.waivedConsolePatterns);
  const toWaivers = new Set(to.waivedConsolePatterns);
  if ([...toWaivers].some((waiver) => !fromWaivers.has(waiver))) return false;

  const fromAssertions = new Set(from.mandatoryAssertions);
  const toAssertions = new Set(to.mandatoryAssertions);
  if ([...fromAssertions].some((assertion) => !toAssertions.has(assertion))) return false;

  const nextViewports = new Map(to.viewports.map((viewport) => [viewport.id, viewport]));
  if (nextViewports.size !== to.viewports.length) return false;
  let stricterViewport = to.viewports.length > from.viewports.length;
  for (const previous of from.viewports) {
    const proposed = nextViewports.get(previous.id);
    if (
      !proposed || previous.width !== proposed.width || previous.height !== proposed.height ||
      (previous.isMobile && !proposed.isMobile) ||
      (previous.hasTouch && !proposed.hasTouch)
    ) return false;
    stricterViewport ||= previous.isMobile !== proposed.isMobile || previous.hasTouch !== proposed.hasTouch;
  }

  return (
    (!from.requiresWebGL && to.requiresWebGL) ||
    (!from.requiresPressMakeHook && to.requiresPressMakeHook) ||
    (Boolean(from.allowSmokePromotion) && !to.allowSmokePromotion) ||
    to.bootTimeoutMs < from.bootTimeoutMs ||
    toWaivers.size < fromWaivers.size ||
    toAssertions.size > fromAssertions.size ||
    stricterViewport
  );
}

export type BeginOrReplayResult =
  | { replayed: false; attempt: AttemptRecord }
  | { replayed: true; attempt: AttemptRecord; revision?: RevisionRecord };

export type AssetCandidateClaimResult =
  | { action: "reuse_ready"; candidate: AssetCandidate }
  | { action: "in_progress"; candidate: AssetCandidate }
  | { action: "fetch_remote"; candidate: AssetCandidate }
  | { action: "poll_remote"; candidate: AssetCandidate }
  | { action: "submit"; candidate: AssetCandidate };

export interface AssetGenerationInput {
  effectivePrompt: string;
  provider: string;
  model: string;
  aspectRatio?: "1:1" | "16:9" | "9:16" | "4:3" | "3:4";
  transparentBackground?: boolean;
  /** A completed preview is billable even if it is never adopted into the game. */
  previewOnly?: true;
  /** The committed source containing the original slot reference, when requested. */
  sourceReference?: { sourceRev: string; path: string };
}

/**
 * Single-file SQLite WAL ledger (`synchronous = FULL`) ensuring:
 * - Exclusive DB-enforced project write lease (`active_attempt_id`) spanning edit, commit & workspace sync
 * - Trusted DB-stored project PlaytestPolicy & attempt-bound candidate `(sourceRev, artifactDigestHex, seed, scene)`
 * - Authoritative `evaluatePromotionGate` reading trusted policy directly from SQLite inside `commitVerifiedRevision`
 * - Insert-only playtest evidence immutability
 * - Crash-recoverable workspace sync generation (`synced_cas_version`, `pending_sync_source_rev`, baseline)
 * - Exclusive atomic media submission & fetch lease claiming (`local_state='fetching'`)
 */
/**
 * Shared path extractor used by BOTH `LocalLedger.collectCasRetentionRefs` (GC) and
 * `StudioHost.getRevisionEvidence` (frame reader) so every readable frame directory under
 * `.pressmake/cas/evidence/<dirId>/...` is guaranteed to be preserved by CAS GC!
 */
export function extractEvidenceRetentionTopDir(rawPath: string | null | undefined): string | null {
  if (typeof rawPath !== "string" || !rawPath.trim()) return null;
  const norm = rawPath.replace(/\\/g, "/").trim().replace(/^\.\//, "");
  const casMarker = /(?:^|\/)\.pressmake\/cas\/evidence\/(.+)$/i.exec(norm);
  let rel: string;
  if (casMarker?.[1]) {
    rel = casMarker[1];
  } else if (/^evidence\/(.+)$/i.test(norm)) {
    rel = norm.replace(/^evidence\//i, "");
  } else if (/^(?:\/|[a-zA-Z]:\/)/.test(norm)) {
    return null;
  } else {
    rel = norm;
  }
  const topSegment = rel.split("/").filter(Boolean)[0];
  if (!topSegment || topSegment === "." || topSegment === "..") return null;
  return topSegment;
}

function isPidAlive(pid: number | null): boolean {
  if (pid === null || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export class LocalLedger {
  private readonly db: DatabaseSync;
  readonly dbPath: string;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      assertLocalNonNetworkRoot(dbPath);
      dbPath = path.resolve(dbPath);
      const dbDir = path.dirname(dbPath);
      assertNoSymlinkPathSync(dbDir, { leaf: "directory", allowMissing: true });
      mkdirSync(dbDir, { recursive: true });
      for (const suffix of ["", "-wal", "-shm", "-journal"]) {
        assertNoSymlinkPathSync(dbPath + suffix, { leaf: "file", allowMissing: true });
      }
    }
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec("PRAGMA busy_timeout = 5000;");
      const mode = this.db.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode;
      if (dbPath !== ":memory:" && mode !== "wal") {
        throw new Error(`SQLite ledger requires WAL journal mode (got ${String(mode)}): ${dbPath}`);
      }
      this.db.exec(`
        PRAGMA synchronous = FULL;
        PRAGMA foreign_keys = ON;
      `);
      this.migrate();
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  private closed = false;

  isOpen(): boolean {
    return !this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private migrate(): void {
    const schema = `
      CREATE TABLE IF NOT EXISTS projects (
        project_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        engine_id TEXT NOT NULL,
        skeleton_id TEXT NOT NULL,
        archetype_id TEXT,
        look_preset TEXT,
        world_theme TEXT,
        scene_audit_policy_json TEXT,
        serving_profile TEXT NOT NULL,
        preview_rev INTEGER,
        cas_version INTEGER NOT NULL DEFAULT 0,
        synced_cas_version INTEGER NOT NULL DEFAULT 0,
        pending_sync_source_rev TEXT,
        active_attempt_id TEXT,
        active_owner_pid INTEGER,
        baseline_source_rev TEXT,
        baseline_session_json TEXT,
        playtest_profile_json TEXT,
        expected_suite_version TEXT,
        published_rev INTEGER,
        published_digest_label TEXT,
        worker_epoch INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS attempts (
        attempt_id TEXT PRIMARY KEY,
        command_id TEXT NOT NULL UNIQUE,
        request_fingerprint TEXT NOT NULL,
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        base_revision INTEGER NOT NULL,
        base_cas_version INTEGER NOT NULL,
        worker_epoch INTEGER NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        prompt TEXT,
        candidate_source_rev TEXT,
        failure_base_source_rev TEXT,
        candidate_digest_hex TEXT,
        expected_seed INTEGER,
        expected_scene_id TEXT,
        expected_gameplay_mode TEXT,
        evidence_id TEXT,
        error_code TEXT,
        error_message TEXT,
        committed_revision INTEGER,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        UNIQUE (project_id, attempt_id)
      );

      CREATE TABLE IF NOT EXISTS playtest_evidence (
        evidence_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        attempt_id TEXT NOT NULL DEFAULT '',
        artifact_digest_hex TEXT NOT NULL,
        verification_level TEXT NOT NULL,
        promotable INTEGER NOT NULL,
        evidence_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS revisions (
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        revision INTEGER NOT NULL,
        parent_revision INTEGER,
        command_id TEXT NOT NULL,
        source_rev TEXT NOT NULL,
        artifact_source_rev TEXT,
        artifact_digest_hex TEXT NOT NULL,
        artifact_digest_label TEXT NOT NULL,
        evidence_id TEXT NOT NULL REFERENCES playtest_evidence(evidence_id),
        pi_active_leaf_id TEXT,
        summary TEXT NOT NULL,
        verification_track TEXT,
        needs_full_ship_check INTEGER,
        created_at TEXT NOT NULL,
        PRIMARY KEY (project_id, revision)
      );

      CREATE TABLE IF NOT EXISTS session_snapshots (
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        revision INTEGER NOT NULL,
        adapter_kind TEXT NOT NULL,
        provider TEXT NOT NULL,
        model_id TEXT NOT NULL,
        active_leaf_id TEXT,
        snapshot_json TEXT NOT NULL,
        saved_at TEXT NOT NULL,
        PRIMARY KEY (project_id, revision),
        FOREIGN KEY (project_id, revision) REFERENCES revisions(project_id, revision)
      );

      CREATE TABLE IF NOT EXISTS visible_chat_entries (
        entry_id INTEGER PRIMARY KEY,
        previous_entry_id INTEGER REFERENCES visible_chat_entries(entry_id),
        items_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS visible_chat_heads (
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        revision INTEGER NOT NULL,
        entry_id INTEGER REFERENCES visible_chat_entries(entry_id),
        PRIMARY KEY (project_id, revision)
      );

      CREATE TABLE IF NOT EXISTS asset_candidates (
        candidate_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        slot_id TEXT NOT NULL,
        provider_account_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_fingerprint TEXT NOT NULL,
        status TEXT NOT NULL,
        remote_status TEXT NOT NULL DEFAULT 'not_submitted',
        local_state TEXT NOT NULL DEFAULT 'none',
        fetch_owner_pid INTEGER,
        version INTEGER NOT NULL DEFAULT 1,
        content_hash TEXT,
        local_path TEXT,
        width INTEGER,
        height INTEGER,
        cost_usd REAL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        provider_job_id TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (project_id, provider_account_id, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS cost_ledger (
        entry_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        attempt_id TEXT NOT NULL,
        category TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL,
        succeeded INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (project_id, attempt_id) REFERENCES attempts(project_id, attempt_id)
      );

      CREATE TABLE IF NOT EXISTS asset_generation_ops (
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        provider_account_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        logical_fingerprint TEXT NOT NULL,
        slot_id TEXT NOT NULL,
        reference_digest TEXT,
        generation_input_json TEXT,
        candidate_id TEXT,
        provider TEXT,
        model TEXT,
        cost_usd REAL NOT NULL DEFAULT 0,
        cost_recorded INTEGER NOT NULL DEFAULT 0,
        completed_result_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, provider_account_id, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS ledger_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS prepare_original_telemetry (
        preparation_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        request_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        first_attempt_id TEXT,
        provider_kind TEXT,
        provider TEXT,
        model_id TEXT,
        status TEXT NOT NULL,
        error_category TEXT,
        total_duration_ms REAL NOT NULL,
        stage_timings_json TEXT NOT NULL,
        started_at_utc TEXT NOT NULL,
        finished_at_utc TEXT,
        linked_at_utc TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_attempts_project ON attempts(project_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_attempts_committed_command ON attempts(project_id, command_id)
        WHERE status = 'committed' AND committed_revision IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_attempts_proj_attempt ON attempts(project_id, attempt_id);
      CREATE INDEX IF NOT EXISTS idx_revisions_project ON revisions(project_id, revision DESC);
      CREATE INDEX IF NOT EXISTS idx_cost_project ON cost_ledger(project_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_prepare_telemetry_project ON prepare_original_telemetry(project_id, linked_at_utc DESC);
    `;

    this.runTransaction(() => {
      // Batch durable schema writes instead of syncing the WAL for every table and index.
      this.db.exec(schema);
      const assetCols = this.db.prepare(`PRAGMA table_info(asset_candidates)`).all();
      if (!assetCols.some((column) => column.name === "fetch_owner_pid")) {
        this.db.exec(`ALTER TABLE asset_candidates ADD COLUMN fetch_owner_pid INTEGER`);
      }
      const projectCols = this.db.prepare(`PRAGMA table_info(projects)`).all();
      if (!projectCols.some((column) => column.name === "archetype_id")) {
        this.db.exec(`ALTER TABLE projects ADD COLUMN archetype_id TEXT`);
      }
      if (!projectCols.some((column) => column.name === "look_preset")) {
        this.db.exec(`ALTER TABLE projects ADD COLUMN look_preset TEXT`);
      }
      if (!projectCols.some((column) => column.name === "world_theme")) {
        this.db.exec(`ALTER TABLE projects ADD COLUMN world_theme TEXT`);
      }
      if (!projectCols.some((column) => column.name === "scene_audit_policy_json")) {
        this.db.exec(`ALTER TABLE projects ADD COLUMN scene_audit_policy_json TEXT`);
      }
      const attemptCols = this.db.prepare(`PRAGMA table_info(attempts)`).all();
      if (!attemptCols.some((column) => column.name === "failure_base_source_rev")) {
        this.db.exec(`ALTER TABLE attempts ADD COLUMN failure_base_source_rev TEXT`);
      }
      if (!attemptCols.some((column) => column.name === "prompt")) {
        this.db.exec(`ALTER TABLE attempts ADD COLUMN prompt TEXT`);
      }
      if (!attemptCols.some((column) => column.name === "expected_gameplay_mode")) {
        this.db.exec(`ALTER TABLE attempts ADD COLUMN expected_gameplay_mode TEXT`);
      }
      const opCols = this.db.prepare(`PRAGMA table_info(asset_generation_ops)`).all();
      if (!opCols.some((column) => column.name === "generation_input_json")) {
        this.db.exec(`ALTER TABLE asset_generation_ops ADD COLUMN generation_input_json TEXT`);
      }
      const revisionCols = this.db.prepare(`PRAGMA table_info(revisions)`).all();
      if (!revisionCols.some((column) => column.name === "artifact_source_rev")) {
        this.db.exec(`ALTER TABLE revisions ADD COLUMN artifact_source_rev TEXT`);
      }
      if (!revisionCols.some((column) => column.name === "verification_track")) {
        this.db.exec(`ALTER TABLE revisions ADD COLUMN verification_track TEXT`);
      }
      if (!revisionCols.some((column) => column.name === "needs_full_ship_check")) {
        this.db.exec(`ALTER TABLE revisions ADD COLUMN needs_full_ship_check INTEGER`);
      }
    });

    // Upgrade pre-M2 databases so `cost_ledger` also enforces composite FK `(project_id, attempt_id)`!
    const fkRows = this.db
      .prepare(`PRAGMA foreign_key_list(cost_ledger)`)
      .all() as Array<{ table: string; from: string; to: string }>;
    const hasCompositeAttemptFk =
      fkRows.some((r) => r.table === "attempts" && r.from === "project_id" && r.to === "project_id") &&
      fkRows.some((r) => r.table === "attempts" && r.from === "attempt_id" && r.to === "attempt_id");
    if (!hasCompositeAttemptFk) {
      this.db.exec(`PRAGMA foreign_keys = OFF`);
      try {
        this.runTransaction(() => {
          this.db.exec(`
            CREATE TABLE cost_ledger_v2 (
              entry_id TEXT PRIMARY KEY,
              project_id TEXT NOT NULL REFERENCES projects(project_id),
              attempt_id TEXT NOT NULL,
              category TEXT NOT NULL,
              provider TEXT NOT NULL,
              model TEXT NOT NULL,
              input_tokens INTEGER NOT NULL DEFAULT 0,
              output_tokens INTEGER NOT NULL DEFAULT 0,
              cost_usd REAL NOT NULL,
              succeeded INTEGER NOT NULL,
              created_at TEXT NOT NULL,
              FOREIGN KEY (project_id, attempt_id) REFERENCES attempts(project_id, attempt_id)
            );
            INSERT INTO cost_ledger_v2
              SELECT c.entry_id, c.project_id, c.attempt_id, c.category, c.provider, c.model,
                     c.input_tokens, c.output_tokens, c.cost_usd, c.succeeded, c.created_at
              FROM cost_ledger c
              INNER JOIN attempts a ON a.project_id = c.project_id AND a.attempt_id = c.attempt_id;
            DROP TABLE cost_ledger;
            ALTER TABLE cost_ledger_v2 RENAME TO cost_ledger;
            CREATE INDEX IF NOT EXISTS idx_cost_project ON cost_ledger(project_id, created_at DESC);
          `);
        });
      } finally {
        this.db.exec(`PRAGMA foreign_keys = ON`);
      }
    }

    // Idempotent one-time historical cleanup of known human-visible text fields while preserving
    // revision numbers, CAS versions, source_rev/artifact digests, snapshot identity, and chat entry links.
    const sanitizedMarker = this.db
      .prepare(`SELECT value FROM ledger_meta WHERE key = 'chat_sanitize_v2'`)
      .get() as { value: string } | undefined;
    if (!sanitizedMarker) {
      this.runTransaction(() => {
        const entryRows = this.db
          .prepare(`SELECT entry_id, items_json FROM visible_chat_entries`)
          .all() as Array<{ entry_id: number; items_json: string }>;
        const updateEntry = this.db.prepare(
          `UPDATE visible_chat_entries SET items_json = ? WHERE entry_id = ?`,
        );
        for (const row of entryRows) {
          try {
            const parsed = JSON.parse(row.items_json) as ChatHistoryItem[];
            if (!Array.isArray(parsed)) continue;
            const cleaned = sanitizeVisibleChatItems(parsed, "storage");
            const nextJson = JSON.stringify(cleaned);
            if (cleaned.some((item, index) => item !== parsed[index])) {
              updateEntry.run(nextJson, row.entry_id);
            }
          } catch {
            // Preserve unreadable legacy rows without corrupting history linkage
          }
        }

        const revRows = this.db
          .prepare(`SELECT project_id, revision, summary FROM revisions`)
          .all() as Array<{ project_id: string; revision: number; summary: string }>;
        const updateRevSummary = this.db.prepare(
          `UPDATE revisions SET summary = ? WHERE project_id = ? AND revision = ?`,
        );
        for (const row of revRows) {
          const cleaned = sanitizeCreatorDisplayText(row.summary, true);
          if (cleaned !== row.summary) {
            updateRevSummary.run(cleaned, row.project_id, row.revision);
          }
        }

        const snapRows = this.db
          .prepare(`SELECT project_id, revision, snapshot_json FROM session_snapshots`)
          .all() as Array<{ project_id: string; revision: number; snapshot_json: string }>;
        const updateSnap = this.db.prepare(
          `UPDATE session_snapshots SET snapshot_json = ? WHERE project_id = ? AND revision = ?`,
        );
        for (const row of snapRows) {
          try {
            const parsed = SessionSnapshotSchema.parse(JSON.parse(row.snapshot_json));
            const cleaned = sanitizeSessionSnapshotVisibleText(parsed, "storage");
            if (cleaned !== parsed) {
              updateSnap.run(JSON.stringify(cleaned), row.project_id, row.revision);
            }
          } catch {
            // Preserve unreadable legacy snapshots without breaking project open
          }
        }

        const baselineRows = this.db
          .prepare(`SELECT project_id, baseline_session_json FROM projects WHERE baseline_session_json IS NOT NULL`)
          .all() as Array<{ project_id: string; baseline_session_json: string }>;
        const updateBaseline = this.db.prepare(
          `UPDATE projects SET baseline_session_json = ? WHERE project_id = ?`,
        );
        for (const row of baselineRows) {
          try {
            const parsed = SessionSnapshotSchema.parse(JSON.parse(row.baseline_session_json));
            const cleaned = sanitizeSessionSnapshotVisibleText(parsed, "storage");
            if (cleaned !== parsed) {
              updateBaseline.run(JSON.stringify(cleaned), row.project_id);
            }
          } catch {
            // Preserve unreadable baseline snapshot
          }
        }

        this.db
          .prepare(
            `INSERT INTO ledger_meta (key, value) VALUES ('chat_sanitize_v2', ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          )
          .run(new Date().toISOString());
      });
    }
  }

  private runTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // already rolled back
      }
      throw err;
    }
  }

  createProject(
    meta: ProjectMeta,
    initialPolicy?: ProjectPlaytestPolicy,
    initializationLeaseId?: string,
  ): ProjectPointers {
    const now = meta.createdAt;
    this.db
      .prepare(
        `INSERT INTO projects (
          project_id, name, engine_id, skeleton_id, archetype_id, look_preset, world_theme, scene_audit_policy_json, serving_profile,
          preview_rev, cas_version, synced_cas_version, pending_sync_source_rev,
          active_attempt_id, active_owner_pid, baseline_source_rev, baseline_session_json,
          playtest_profile_json, expected_suite_version,
          published_rev, published_digest_label, worker_epoch, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, NULL, ?, ?, NULL, NULL, ?, ?, NULL, NULL, 1, ?, ?)`,
      )
      .run(
        meta.projectId,
        meta.name,
        meta.engineId,
        meta.skeletonId,
        meta.archetypeId ?? null,
        meta.lookPreset ?? null,
        meta.worldTheme ?? null,
        meta.sceneAuditPolicy ? JSON.stringify(SceneAuditPolicySchema.parse(meta.sceneAuditPolicy)) : null,
        meta.servingProfile,
        initializationLeaseId ?? null,
        initializationLeaseId === undefined ? null : process.pid,
        initialPolicy ? JSON.stringify(withExplicitGameplayMode(initialPolicy.profile)) : null,
        initialPolicy ? initialPolicy.expectedSuiteVersion : null,
        now,
        now,
      );
    return {
      projectId: meta.projectId,
      previewRev: null,
      casVersion: 0,
      publishedRev: null,
      publishedDigestLabel: null,
      workerEpoch: 1,
      updatedAt: now,
    };
  }

  renameProject(projectId: string, rawName: string): ProjectMeta {
    const trimmed = rawName.trim();
    if (!trimmed || trimmed.length > 80) {
      throw new Error("Project name must be 1..80 non-whitespace characters");
    }
    const now = new Date().toISOString();
    return this.runTransaction(() => {
      const res = this.db
        .prepare(`UPDATE projects SET name = ?, updated_at = ? WHERE project_id = ?`)
        .run(trimmed, now, projectId);
      if (res.changes !== 1) {
        throw new Error(`Project not found: ${projectId}`);
      }
      const updated = this.getProject(projectId);
      if (!updated) throw new Error(`Project missing after rename: ${projectId}`);
      return {
        projectId: updated.projectId,
        name: updated.name,
        engineId: updated.engineId,
        skeletonId: updated.skeletonId,
        ...(updated.archetypeId ? { archetypeId: updated.archetypeId } : {}),
        ...(updated.lookPreset ? { lookPreset: updated.lookPreset } : {}),
        ...(updated.worldTheme ? { worldTheme: updated.worldTheme } : {}),
        ...(updated.sceneAuditPolicy ? { sceneAuditPolicy: updated.sceneAuditPolicy } : {}),
        servingProfile: updated.servingProfile,
        createdAt: updated.createdAt,
      };
    });
  }

  /**
   * Computes exact CAS retention references for safe cold-pruning & reachability GC:
   * - Preserves ALL committed revision `source_rev`s + baseline + pending sync + active attempts
   * - Retains built `artifacts` & `evidence` (including frame directories under `evidence/<attemptId>/`)
   *   for `preview_rev`, `published_rev`, and the newest `keepRecentArtifacts` revisions
   * - For external-toolchain engines (`godot-4`), pins ALL committed artifacts so rollback never depends
   *   on future local Godot binary or export template changes.
   */
  collectCasRetentionRefs(
    projectId: string,
    keepRecentArtifacts = 10,
  ): {
    protectedSourceRevs: Set<string>;
    keepArtifactDigests: Set<string>;
    keepEvidenceIds: Set<string>;
    keepCandidateBasenames: Set<string>;
  } {
    const protectedSourceRevs = new Set<string>();
    const keepArtifactDigests = new Set<string>();
    const keepEvidenceIds = new Set<string>();
    const keepCandidateBasenames = new Set<string>();

    const projRow = this.db
      .prepare(
        `SELECT engine_id, preview_rev, published_rev, baseline_source_rev, pending_sync_source_rev
         FROM projects WHERE project_id = ?`,
      )
      .get(projectId) as
      | {
          engine_id: string;
          preview_rev: number | null;
          published_rev: number | null;
          baseline_source_rev: string | null;
          pending_sync_source_rev: string | null;
        }
      | undefined;

    if (projRow?.baseline_source_rev) protectedSourceRevs.add(projRow.baseline_source_rev);
    if (projRow?.pending_sync_source_rev) protectedSourceRevs.add(projRow.pending_sync_source_rev);

    const addEvidenceFrameDirs = (rawEvidenceJson: string | null | undefined, attemptId?: string | null) => {
      if (attemptId && attemptId.trim()) {
        keepEvidenceIds.add(attemptId.trim());
      }
      if (!rawEvidenceJson) return;
      try {
        const parsed = JSON.parse(rawEvidenceJson) as {
          evidenceId?: string;
          contactSheetPaths?: string[];
          tracePath?: string;
        };
        if (typeof parsed.evidenceId === "string" && parsed.evidenceId) {
          keepEvidenceIds.add(parsed.evidenceId);
        }
        const allPaths = [
          ...(Array.isArray(parsed.contactSheetPaths) ? parsed.contactSheetPaths : []),
          ...(typeof parsed.tracePath === "string" ? [parsed.tracePath] : []),
        ];
        for (const p of allPaths) {
          const topDir = extractEvidenceRetentionTopDir(p);
          if (topDir) {
            keepEvidenceIds.add(topDir);
          }
        }
      } catch {
        // ignore unparseable evidence JSON
      }
    };

    const revRows = this.db
      .prepare(
        `SELECT r.revision, r.source_rev, r.artifact_digest_hex, r.evidence_id,
                pe.attempt_id AS attempt_id, pe.evidence_json AS evidence_json
         FROM revisions r
         LEFT JOIN playtest_evidence pe ON pe.evidence_id = r.evidence_id
         WHERE r.project_id = ?
         ORDER BY r.revision DESC`,
      )
      .all(projectId) as Array<{
      revision: number;
      attempt_id: string | null;
      source_rev: string;
      artifact_digest_hex: string;
      evidence_id: string;
      evidence_json: string | null;
    }>;
    const pinAllArtifacts = projRow?.engine_id === "godot-4";
    const keepLimit = Math.max(1, keepRecentArtifacts);
    revRows.forEach((rev, idx) => {
      protectedSourceRevs.add(rev.source_rev);
      const isPinned =
        pinAllArtifacts ||
        idx < keepLimit ||
        rev.revision === projRow?.preview_rev ||
        rev.revision === projRow?.published_rev;
      if (isPinned) {
        keepArtifactDigests.add(rev.artifact_digest_hex);
        keepEvidenceIds.add(rev.evidence_id);
        addEvidenceFrameDirs(rev.evidence_json, rev.attempt_id);
      }
    });

    const activeAttempts = this.db
      .prepare(
        `SELECT attempt_id, candidate_source_rev, candidate_digest_hex, evidence_id
         FROM attempts
         WHERE project_id = ? AND status IN ('queued','running','building','playtesting')`,
      )
      .all(projectId) as Array<{
      attempt_id: string;
      candidate_source_rev: string | null;
      candidate_digest_hex: string | null;
      evidence_id: string | null;
    }>;
    for (const att of activeAttempts) {
      if (att.attempt_id) keepEvidenceIds.add(att.attempt_id);
      if (att.candidate_source_rev) protectedSourceRevs.add(att.candidate_source_rev);
      if (att.candidate_digest_hex) keepArtifactDigests.add(att.candidate_digest_hex);
      if (att.evidence_id) keepEvidenceIds.add(att.evidence_id);
    }

    const activeCandidates = this.db
      .prepare(
        `SELECT local_path FROM asset_candidates
         WHERE project_id = ? AND local_path IS NOT NULL
           AND status IN ('queued','generating','ready')`,
      )
      .all(projectId) as Array<{ local_path: string }>;
    for (const c of activeCandidates) {
      const base = c.local_path.split(/[\\/]/).pop();
      if (base) keepCandidateBasenames.add(base);
    }

    return {
      protectedSourceRevs,
      keepArtifactDigests,
      keepEvidenceIds,
      keepCandidateBasenames,
    };
  }

  /**
   * Acquires the cross-process exclusive project lease (`projects.active_attempt_id`) for maintenance
   * operations (CAS GC, cold artifact rebuild, ZIP export) so Worker & CLI processes strictly coordinate
   * and GC can NEVER prune a revision committed concurrently by another process!
   */
  acquireMaintenanceLease(
    projectId: string,
    opts?: string | { leaseId?: string; expectedWorkerEpoch?: number },
  ): { leaseId: string; workerEpoch: number } {
    const leaseId =
      typeof opts === "string" ? opts : (opts?.leaseId ?? `maint-${randomUUID()}`);
    const expectedWorkerEpoch = typeof opts === "object" ? opts.expectedWorkerEpoch : undefined;
    return this.runTransaction(() => {
      const sync = this.getProjectSyncState(projectId);
      if (!sync) {
        throw new Error(`Project not found: ${projectId}`);
      }
      if (sync.activeAttemptId !== null) {
        throw new LedgerConflictError(
          `Project "${projectId}" is busy with active operation "${sync.activeAttemptId}" (pid=${String(sync.activeOwnerPid)})`,
        );
      }
      if (expectedWorkerEpoch !== undefined && sync.workerEpoch !== expectedWorkerEpoch) {
        throw new LedgerConflictError(
          `Stale workerEpoch while acquiring maintenance lease: expected ${sync.workerEpoch}, got ${expectedWorkerEpoch}`,
        );
      }
      const now = new Date().toISOString();
      const res =
        expectedWorkerEpoch !== undefined
          ? this.db
              .prepare(
                `UPDATE projects
                 SET active_attempt_id = ?, active_owner_pid = ?, updated_at = ?
                 WHERE project_id = ? AND active_attempt_id IS NULL AND worker_epoch = ?`,
              )
              .run(leaseId, process.pid, now, projectId, expectedWorkerEpoch)
          : this.db
              .prepare(
                `UPDATE projects
                 SET active_attempt_id = ?, active_owner_pid = ?, updated_at = ?
                 WHERE project_id = ? AND active_attempt_id IS NULL`,
              )
              .run(leaseId, process.pid, now, projectId);
      if (res.changes !== 1) {
        throw new LedgerConflictError(`Project "${projectId}" became busy while acquiring maintenance lease`);
      }
      return { leaseId, workerEpoch: sync.workerEpoch };
    });
  }

  releaseMaintenanceLease(projectId: string, leaseId: string): boolean {
    return this.runTransaction(() => {
      const now = new Date().toISOString();
      const res = this.db
        .prepare(
          `UPDATE projects
           SET active_attempt_id = NULL, active_owner_pid = NULL, updated_at = ?
           WHERE project_id = ? AND active_attempt_id = ?`,
        )
        .run(now, projectId, leaseId);
      return res.changes === 1;
    });
  }

  /**
   * Write-once registration of the authoritative EngineAdapter `PlaytestProfile` and `expectedSuiteVersion`.
   * P0-5: Once bound to a project, a different `TurnOrchestrator` or weaker adapter CANNOT overwrite it!
   */
  registerProjectPolicy(
    projectId: string,
    profile: PlaytestProfile,
    expectedSuiteVersion: string,
  ): void {
    if (!expectedSuiteVersion.trim()) {
      throw new Error("expectedSuiteVersion must be non-empty");
    }
    const explicitProfile = withExplicitGameplayMode(profile);
    this.runTransaction(() => {
      const existing = this.getProjectPolicy(projectId);
      if (existing) {
        const canonicalExisting = canonicalJson(stripUndefinedForJson(withExplicitGameplayMode(existing.profile)));
        const sameProfile = canonicalExisting === canonicalJson(stripUndefinedForJson(explicitProfile));
        const sameSuite = existing.expectedSuiteVersion === expectedSuiteVersion;
        const safeSuiteUpgrade = !sameSuite && isSafePolicySuiteUpgrade(existing.expectedSuiteVersion, expectedSuiteVersion);
        if (sameProfile && sameSuite) {
          return;
        }
        // Read-only compatibility branch for already-bound strict fighting projects:
        // accept the original unbound adapter profile ONLY when same suite (or safe forward suite
        // upgrade) AND the full deterministic fighting merge reproduces the exact already-bound policy.
        let matchesBoundFightingProfile = false;
        if (
          (sameSuite || safeSuiteUpgrade) &&
          existing.profile.uiCraftProfile === "fighting-ui-v1" &&
          existing.profile.fighterUiEvidence &&
          !hasFightingUiBinding(explicitProfile)
        ) {
          try {
            const merged = mergeFightingUiCraftProfile(explicitProfile, existing.profile.fighterUiEvidence);
            matchesBoundFightingProfile = canonicalJson(stripUndefinedForJson(merged)) === canonicalExisting;
          } catch {
            // Fall through to immutable replacement rejection
          }
        }
        if (sameSuite && matchesBoundFightingProfile) {
          return;
        }
        // Explicit safe one-way suite upgrade (e.g. 1.0.0 -> 1.1.0) preserving the bound profile
        // and keeping historical 1.0.0 evidence readable while requiring fresh 1.1.0 evidence for promotion.
        if (safeSuiteUpgrade && (sameProfile || matchesBoundFightingProfile)) {
          const now = new Date().toISOString();
          this.db
            .prepare(
              `UPDATE projects
               SET expected_suite_version = ?, updated_at = ?
               WHERE project_id = ? AND expected_suite_version = ?`,
            )
            .run(expectedSuiteVersion, now, projectId, existing.expectedSuiteVersion);
          return;
        }
        throw new PromotionGateError(
          `Refusing to overwrite immutable PlaytestPolicy on project "${projectId}" (existing suite=${existing.expectedSuiteVersion}, attempted suite=${expectedSuiteVersion})`,
        );
      }
      if (hasFightingUiBinding(explicitProfile)) {
        throw new PromotionGateError("Register the base PlaytestPolicy before binding fighting-ui-v1");
      }
      const now = new Date().toISOString();
      const res = this.db
        .prepare(
          `UPDATE projects
           SET playtest_profile_json = ?, expected_suite_version = ?, updated_at = ?
           WHERE project_id = ? AND playtest_profile_json IS NULL AND expected_suite_version IS NULL`,
        )
        .run(JSON.stringify(explicitProfile), expectedSuiteVersion, now, projectId);
      if (res.changes !== 1) {
        throw new Error(`Project not found or policy concurrently set: ${projectId}`);
      }
    });
  }

  /**
   * Monotonically binds initial art-direction & V2 scene-audit policy on an uncommitted blank project
   * (created without an initial prompt) when its first prompt arrives. Refuses to alter non-blank,
   * already-committed (`previewRev !== null`), or already-bound projects.
   */
  bindInitialBlankProjectPolicy(params: {
    projectId: string;
    projectPatch: {
      archetypeId?: string;
      lookPreset?: LookPresetId;
      worldTheme?: WorldThemeId;
      sceneAuditPolicy?: SceneAuditPolicy;
    };
    policy: ProjectPlaytestPolicy;
    lease: { leaseId: string; workerEpoch: number };
  }): ProjectMeta & { pointers: ProjectPointers } {
    const { projectId, projectPatch, policy, lease } = params;
    if (!policy.expectedSuiteVersion.trim()) {
      throw new Error("expectedSuiteVersion must be non-empty");
    }
    if (hasFightingUiBinding(policy.profile)) {
      throw new PromotionGateError("Initial blank project policy cannot bind fighting-ui-v1");
    }
    const validatedLookPreset =
      projectPatch.lookPreset !== undefined ? LookPresetIdSchema.parse(projectPatch.lookPreset) : undefined;
    const validatedWorldTheme =
      projectPatch.worldTheme !== undefined ? WorldThemeIdSchema.parse(projectPatch.worldTheme) : undefined;
    const validatedSceneAuditPolicy =
      projectPatch.sceneAuditPolicy !== undefined
        ? SceneAuditPolicySchema.parse(projectPatch.sceneAuditPolicy)
        : undefined;
    const profileLookPreset =
      policy.profile.lookPreset !== undefined ? LookPresetIdSchema.parse(policy.profile.lookPreset) : undefined;
    const profileWorldTheme =
      policy.profile.worldTheme !== undefined ? WorldThemeIdSchema.parse(policy.profile.worldTheme) : undefined;
    const profileSceneAuditPolicy =
      policy.profile.sceneAuditPolicy !== undefined
        ? SceneAuditPolicySchema.parse(policy.profile.sceneAuditPolicy)
        : undefined;
    if (validatedLookPreset !== profileLookPreset) {
      throw new PromotionGateError(
        `Refusing inconsistent lookPreset binding on project "${projectId}" (patch=${String(validatedLookPreset)}, profile=${String(profileLookPreset)})`,
      );
    }
    if (validatedWorldTheme !== profileWorldTheme) {
      throw new PromotionGateError(
        `Refusing inconsistent worldTheme binding on project "${projectId}" (patch=${String(validatedWorldTheme)}, profile=${String(profileWorldTheme)})`,
      );
    }
    if (
      canonicalJson(stripUndefinedForJson(validatedSceneAuditPolicy ?? null)) !==
      canonicalJson(stripUndefinedForJson(profileSceneAuditPolicy ?? null))
    ) {
      throw new PromotionGateError(
        `Refusing inconsistent sceneAuditPolicy binding on project "${projectId}"`,
      );
    }
    if (
      projectPatch.archetypeId !== undefined &&
      policy.profile.archetypeId !== projectPatch.archetypeId
    ) {
      throw new PromotionGateError(
        `Refusing inconsistent archetypeId binding on project "${projectId}" (patch=${projectPatch.archetypeId}, profile=${String(policy.profile.archetypeId)})`,
      );
    }
    const bindingLookPreset = validatedLookPreset;
    const bindingSceneAuditPolicy = validatedSceneAuditPolicy;
    const bindingWorldTheme = validatedWorldTheme ?? bindingSceneAuditPolicy?.worldTheme;
    if (bindingLookPreset === undefined && bindingSceneAuditPolicy === undefined) {
      throw new PromotionGateError(
        `Refusing no-op initial blank policy binding on project "${projectId}"`,
      );
    }

    return this.runTransaction(() => {
      this.assertActiveLease(projectId, lease.leaseId, lease.workerEpoch);
      const project = this.getProject(projectId);
      if (!project) {
        throw new Error(`Project not found: ${projectId}`);
      }
      const existing = this.getProjectPolicy(projectId);
      const hasAnyRevision = Boolean(
        this.db.prepare(`SELECT 1 FROM revisions WHERE project_id = ? LIMIT 1`).get(projectId),
      );
      const fightingBinding = existing?.profile.uiCraftProfile === "fighting-ui-v1"
        ? existing.profile.fighterUiEvidence
        : undefined;
      const upgradedPolicy = fightingBinding
        ? { ...policy, profile: mergeFightingUiCraftProfile(policy.profile, fightingBinding) }
        : policy;
      if (
        project.skeletonId !== "blank" ||
        project.pointers.previewRev !== null ||
        hasAnyRevision ||
        project.lookPreset !== undefined ||
        project.sceneAuditPolicy !== undefined ||
        (existing !== null && (
          (hasFightingUiBinding(existing.profile) && !fightingBinding) ||
          !isMonotonicInitialBlankPolicyUpgrade(existing, upgradedPolicy)
        ))
      ) {
        throw new PromotionGateError(
          `Refusing to bind or overwrite PlaytestPolicy on project "${projectId}"`,
        );
      }
      const explicitProfile = withExplicitGameplayMode(upgradedPolicy.profile);
      const now = new Date().toISOString();
      const res = this.db
        .prepare(
          `UPDATE projects
           SET archetype_id = COALESCE(?, archetype_id),
               look_preset = COALESCE(?, look_preset),
               world_theme = COALESCE(?, world_theme),
               scene_audit_policy_json = COALESCE(?, scene_audit_policy_json),
               playtest_profile_json = ?,
               expected_suite_version = ?,
               updated_at = ?
           WHERE project_id = ?
             AND skeleton_id = 'blank'
             AND preview_rev IS NULL
             AND look_preset IS NULL
             AND scene_audit_policy_json IS NULL`,
        )
        .run(
          projectPatch.archetypeId ?? null,
          bindingLookPreset ?? null,
          bindingWorldTheme ?? null,
          bindingSceneAuditPolicy ? JSON.stringify(bindingSceneAuditPolicy) : null,
          JSON.stringify(explicitProfile),
          policy.expectedSuiteVersion,
          now,
          projectId,
        );
      if (res.changes !== 1) {
        throw new PromotionGateError(
          `Refusing to bind or overwrite PlaytestPolicy on project "${projectId}"`,
        );
      }
      const updated = this.getProject(projectId);
      if (!updated) throw new Error(`Project missing after policy binding: ${projectId}`);
      return updated;
    });
  }

  /** Publishes a verified legacy Godot policy upgrade and the sealed pre-v1 baseline together. */
  upgradeLegacyGodotPolicy(params: {
    projectId: string;
    policy: ProjectPlaytestPolicy;
    lease: { leaseId: string; workerEpoch: number };
    baselineSourceRev?: string;
  }): void {
    const { projectId, policy, lease, baselineSourceRev } = params;
    this.runTransaction(() => {
      this.assertActiveLease(projectId, lease.leaseId, lease.workerEpoch);
      const project = this.getProject(projectId)!;
      const existing = this.getProjectPolicy(projectId);
      if (project.engineId !== "godot-4" || !existing || !isMonotonicGodotUpgrade(existing, policy)) {
        throw new PromotionGateError(`Refusing to weaken or replace the Godot PlaytestPolicy on project "${projectId}"`);
      }
      if ((project.pointers.previewRev === null) !== (baselineSourceRev !== undefined)) {
        throw new LedgerConflictError("Godot policy upgrade requires a sealed baseline exactly when v1 is uncommitted");
      }
      this.db
        .prepare(
          `UPDATE projects
           SET playtest_profile_json = ?, baseline_source_rev = COALESCE(?, baseline_source_rev), updated_at = ?
           WHERE project_id = ?`,
        )
        .run(JSON.stringify(withExplicitGameplayMode(policy.profile)), baselineSourceRev ?? null, new Date().toISOString(), projectId);
    });
  }

  /**
   * One-way, lease-and-CAS-guarded trusted upgrade attaching `fighting-ui-v1`,
   * explicit fighter/HUD/HP bindings, and standard `mobile-landscape` viewport if missing.
   * Idempotent on identical binding; throws `LedgerConflictError` on mismatched binding,
   * revision/CAS conflict, or active writes. Preserves playable pointer, CAS, suite, and history.
   */
  bindFightingUiCraftProfile(params: {
    projectId: string;
    binding: FightingUiCraftBinding;
    expectedRevision: number;
    expectedCasVersion: number;
    lease: { leaseId: string; workerEpoch: number };
  }): ProjectPlaytestPolicy {
    const { projectId, expectedRevision, expectedCasVersion, lease } = params;
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      throw new Error(`expectedRevision must be a non-negative integer (got ${String(expectedRevision)})`);
    }
    const normalizedBinding = normalizeFightingUiCraftBinding(params.binding);
    return this.runTransaction(() => {
      this.assertActiveLease(projectId, lease.leaseId, lease.workerEpoch);
      const sync = this.getProjectSyncState(projectId);
      if (!sync) {
        throw new Error(`Project not found: ${projectId}`);
      }
      const activeTurn = this.db.prepare("SELECT 1 FROM attempts WHERE attempt_id = ?").get(lease.leaseId);
      if (activeTurn || sync.activeOwnerPid !== process.pid) {
        throw new LedgerConflictError(`Project "${projectId}" requires an owned maintenance lease for fighting-ui-v1 binding`);
      }
      if (sync.pendingSyncSourceRev !== null || sync.syncedCasVersion !== sync.casVersion) {
        throw new LedgerConflictError(
          `Project "${projectId}" has an active pending workspace sync; refusing fighting-ui-v1 binding`,
        );
      }
      const currentPreview = sync.previewRev ?? 0;
      if (currentPreview !== expectedRevision) {
        throw new LedgerConflictError(
          `Revision CAS conflict binding fighting-ui-v1 on "${projectId}": current=${currentPreview}, expected=${expectedRevision}`,
        );
      }
      if (sync.casVersion !== expectedCasVersion) {
        throw new LedgerConflictError(
          `Monotonic CAS conflict binding fighting-ui-v1 on "${projectId}": current=${sync.casVersion}, expected=${expectedCasVersion}`,
        );
      }
      const existing = this.getProjectPolicy(projectId);
      if (!existing) {
        throw new PromotionGateError(
          `Project "${projectId}" has no existing trusted PlaytestPolicy to bind fighting-ui-v1`,
        );
      }
      if (hasFightingUiBinding(existing.profile)) {
        const existingBinding = existing.profile.fighterUiEvidence;
        const expectedUpgraded = mergeFightingUiCraftProfile(existing.profile, normalizedBinding);
        const sameBinding =
          existing.profile.uiCraftProfile === "fighting-ui-v1" &&
          existingBinding !== undefined &&
          canonicalJson(stripUndefinedForJson(existingBinding)) ===
            canonicalJson(stripUndefinedForJson(normalizedBinding)) &&
          canonicalJson(stripUndefinedForJson(withExplicitGameplayMode(existing.profile))) ===
            canonicalJson(stripUndefinedForJson(expectedUpgraded));
        if (sameBinding) {
          return existing;
        }
        throw new LedgerConflictError(
          `Conflicting fighting-ui-v1 binding on project "${projectId}": already bound to a different fighting profile or actor/HUD binding`,
        );
      }
      const upgradedProfile = mergeFightingUiCraftProfile(existing.profile, normalizedBinding);
      const now = new Date().toISOString();
      const res = this.db
        .prepare(
          `UPDATE projects
           SET playtest_profile_json = ?, updated_at = ?
           WHERE project_id = ?
             AND active_attempt_id = ?
             AND worker_epoch = ?
             AND cas_version = ?
             AND COALESCE(preview_rev, 0) = ?`,
        )
        .run(
          JSON.stringify(upgradedProfile),
          now,
          projectId,
          lease.leaseId,
          lease.workerEpoch,
          sync.casVersion,
          expectedRevision,
        );
      if (res.changes !== 1) {
        throw new LedgerConflictError(`Project "${projectId}" changed concurrently while binding fighting-ui-v1`);
      }
      return {
        profile: upgradedProfile,
        expectedSuiteVersion: existing.expectedSuiteVersion,
      };
    });
  }

  getProjectPolicy(projectId: string): ProjectPlaytestPolicy | null {
    const row = this.db
      .prepare(
        `SELECT playtest_profile_json, expected_suite_version FROM projects WHERE project_id = ?`,
      )
      .get(projectId) as
      | { playtest_profile_json: string | null; expected_suite_version: string | null }
      | undefined;
    if (!row || !row.playtest_profile_json || !row.expected_suite_version) {
      return null;
    }
    return {
      profile: JSON.parse(row.playtest_profile_json) as PlaytestProfile,
      expectedSuiteVersion: row.expected_suite_version,
    };
  }

  getProject(projectId: string): (ProjectMeta & { pointers: ProjectPointers }) | null {
    const row = this.db
      .prepare(`SELECT * FROM projects WHERE project_id = ?`)
      .get(projectId) as Record<string, unknown> | undefined;
    if (!row) return null;
    let parsedPolicy: SceneAuditPolicy | undefined;
    if (typeof row.scene_audit_policy_json === "string") {
      try {
        const parsed = SceneAuditPolicySchema.safeParse(JSON.parse(row.scene_audit_policy_json));
        if (parsed.success) parsedPolicy = parsed.data;
      } catch {
        // ignore malformed optional JSON
      }
    }
    let parsedWorldTheme: WorldThemeId | undefined;
    if (typeof row.world_theme === "string") {
      const parsed = WorldThemeIdSchema.safeParse(row.world_theme);
      if (parsed.success) parsedWorldTheme = parsed.data;
    }
    if ((!parsedPolicy || !parsedWorldTheme) && typeof row.playtest_profile_json === "string") {
      try {
        const prof = JSON.parse(row.playtest_profile_json) as {
          sceneAuditPolicy?: unknown;
          worldTheme?: unknown;
        };
        if (!parsedPolicy && prof.sceneAuditPolicy !== undefined) {
          const parsed = SceneAuditPolicySchema.safeParse(prof.sceneAuditPolicy);
          if (parsed.success) parsedPolicy = parsed.data;
        }
        if (!parsedWorldTheme && prof.worldTheme !== undefined) {
          const parsed = WorldThemeIdSchema.safeParse(prof.worldTheme);
          if (parsed.success) parsedWorldTheme = parsed.data;
        }
      } catch {
        // ignore malformed optional JSON
      }
    }
    if (!parsedWorldTheme && parsedPolicy?.worldTheme) {
      parsedWorldTheme = parsedPolicy.worldTheme;
    }
    return {
      projectId: String(row.project_id),
      name: String(row.name),
      engineId: String(row.engine_id) as EngineId,
      skeletonId: String(row.skeleton_id),
      ...(typeof row.archetype_id === "string" ? { archetypeId: row.archetype_id } : {}),
      ...(typeof row.look_preset === "string" && LookPresetIdSchema.safeParse(row.look_preset).success
        ? { lookPreset: LookPresetIdSchema.parse(row.look_preset) }
        : {}),
      ...(parsedWorldTheme ? { worldTheme: parsedWorldTheme } : {}),
      ...(parsedPolicy ? { sceneAuditPolicy: parsedPolicy } : {}),
      servingProfile: String(row.serving_profile) as ServingProfile,
      createdAt: String(row.created_at),
      pointers: {
        projectId: String(row.project_id),
        previewRev: row.preview_rev === null ? null : Number(row.preview_rev),
        casVersion: Number(row.cas_version),
        publishedRev: row.published_rev === null ? null : Number(row.published_rev),
        publishedDigestLabel:
          row.published_digest_label === null ? null : String(row.published_digest_label),
        workerEpoch: Number(row.worker_epoch),
        updatedAt: String(row.updated_at),
      },
    };
  }

  setProjectBaseline(
    projectId: string,
    sourceRev: string,
    sessionSnapshot: SessionSnapshot,
  ): void {
    const parsedSnap = sanitizeSessionSnapshotVisibleText(
      SessionSnapshotSchema.parse(sessionSnapshot),
      "storage",
    );
    this.runTransaction(() => {
      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE projects
           SET baseline_source_rev = COALESCE(baseline_source_rev, ?),
               baseline_session_json = COALESCE(baseline_session_json, ?),
               updated_at = ?
           WHERE project_id = ?`,
        )
        .run(sourceRev, JSON.stringify(parsedSnap), now, projectId);
    });
  }

  /** Saves the durable source baseline and releases the unpublished project's initialization lease atomically. */
  completeProjectInitialization(
    projectId: string,
    leaseId: string,
    sourceRev: string,
    sessionSnapshot: SessionSnapshot,
  ): void {
    const snapshot = sanitizeSessionSnapshotVisibleText(SessionSnapshotSchema.parse(sessionSnapshot), "storage");
    const updated = this.db.prepare(`
      UPDATE projects
      SET baseline_source_rev = ?, baseline_session_json = ?, active_attempt_id = NULL,
          active_owner_pid = NULL, updated_at = ?
      WHERE project_id = ? AND active_attempt_id = ? AND active_owner_pid = ? AND cas_version = 0
        AND preview_rev IS NULL AND baseline_source_rev IS NULL AND baseline_session_json IS NULL
    `).run(sourceRev, JSON.stringify(snapshot), new Date().toISOString(), projectId, leaseId, process.pid);
    if (updated.changes !== 1) {
      throw new LedgerConflictError(`Project "${projectId}" lost its initialization lease before saving the baseline`);
    }
  }

  /** Advances an uninitialized project's source baseline under a maintenance lease. */
  commitUpdatedBaseline(params: {
    projectId: string;
    leaseId: string;
    workerEpoch: number;
    expectedCasVersion: number;
    previousSourceRev: string;
    sourceRev: string;
  }): number {
    const nextVersion = params.expectedCasVersion + 1;
    const updated = this.db.prepare(`
      UPDATE projects SET baseline_source_rev = ?, pending_sync_source_rev = ?, cas_version = ?, updated_at = ?
      WHERE project_id = ? AND preview_rev IS NULL AND active_attempt_id = ? AND worker_epoch = ?
        AND cas_version = ? AND synced_cas_version = cas_version AND baseline_source_rev = ?
    `).run(
      params.sourceRev, params.sourceRev, nextVersion, new Date().toISOString(), params.projectId,
      params.leaseId, params.workerEpoch, params.expectedCasVersion, params.previousSourceRev,
    );
    if (updated.changes !== 1) throw new LedgerConflictError("Project baseline changed before saving instructions");
    return nextVersion;
  }

  getProjectSyncState(projectId: string): ProjectSyncState | null {
    const row = this.db
      .prepare(`SELECT * FROM projects WHERE project_id = ?`)
      .get(projectId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      projectId: String(row.project_id),
      previewRev: row.preview_rev === null ? null : Number(row.preview_rev),
      casVersion: Number(row.cas_version),
      syncedCasVersion: Number(row.synced_cas_version),
      pendingSyncSourceRev:
        row.pending_sync_source_rev === null ? null : String(row.pending_sync_source_rev),
      activeAttemptId: row.active_attempt_id === null ? null : String(row.active_attempt_id),
      activeOwnerPid: row.active_owner_pid === null ? null : Number(row.active_owner_pid),
      workerEpoch: Number(row.worker_epoch),
      baselineSourceRev:
        row.baseline_source_rev === null ? null : String(row.baseline_source_rev),
      baselineSessionSnapshot:
        row.baseline_session_json === null
          ? null
          : sanitizeSessionSnapshotVisibleText(
              SessionSnapshotSchema.parse(JSON.parse(String(row.baseline_session_json))),
              "storage",
            ),
    };
  }

  /**
   * Verifies that `(projectId, attemptId, expectedWorkerEpoch)` still owns the exclusive DB lease.
   * Called right before mutating live `workspaceDir` so fenced old workers NEVER touch live files!
   */
  assertActiveLease(projectId: string, attemptId: string, expectedWorkerEpoch: number): void {
    const sync = this.getProjectSyncState(projectId);
    if (!sync) {
      throw new Error(`Project not found: ${projectId}`);
    }
    if (sync.activeAttemptId !== attemptId || sync.workerEpoch !== expectedWorkerEpoch) {
      throw new LedgerConflictError(
        `Lost exclusive write lease for "${projectId}" (expected attempt=${attemptId}/epoch=${expectedWorkerEpoch}, actual attempt=${String(sync.activeAttemptId)}/epoch=${sync.workerEpoch})`,
      );
    }
  }

  /**
   * Releases `active_attempt_id` / `active_owner_pid` after SQLite commit ALREADY succeeded
   * but the subsequent live-workspace sync failed in a live process.
   * Crucially preserves `pending_sync_source_rev` & `synced_cas_version < cas_version` so the
   * next call reconciles the workspace cleanly instead of deadlocking on `active_attempt_id`.
   */
  releaseCommittedAttemptLease(params: {
    projectId: string;
    attemptId: string;
    expectedWorkerEpoch: number;
  }): boolean {
    return this.runTransaction(() => {
      const now = new Date().toISOString();
      const res = this.db
        .prepare(
          `UPDATE projects
           SET active_attempt_id = NULL,
               active_owner_pid = NULL,
               updated_at = ?
           WHERE project_id = ?
             AND active_attempt_id = ?
             AND worker_epoch = ?`,
        )
        .run(now, params.projectId, params.attemptId, params.expectedWorkerEpoch);
      return res.changes === 1;
    });
  }

  /**
   * Releases the exclusive project write lease AFTER live workspace & session align to SQLite!
   */
  completeWorkspaceSync(params: {
    projectId: string;
    attemptId: string;
    expectedWorkerEpoch: number;
    expectedCasVersion: number;
  }): void {
    this.runTransaction(() => {
      const now = new Date().toISOString();
      const res = this.db
        .prepare(
          `UPDATE projects
           SET synced_cas_version = ?,
               pending_sync_source_rev = NULL,
               active_attempt_id = NULL,
               active_owner_pid = NULL,
               updated_at = ?
           WHERE project_id = ?
             AND active_attempt_id = ?
             AND worker_epoch = ?
             AND cas_version = ?`,
        )
        .run(
          params.expectedCasVersion,
          now,
          params.projectId,
          params.attemptId,
          params.expectedWorkerEpoch,
          params.expectedCasVersion,
        );
      if (res.changes !== 1) {
        throw new LedgerConflictError(
          `Failed to complete lease-protected workspace sync for "${params.projectId}" (attempt=${params.attemptId})`,
        );
      }
    });
  }

  markWorkspaceSynced(projectId: string, expectedCasVersion: number): void {
    this.runTransaction(() => {
      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE projects
           SET synced_cas_version = ?, pending_sync_source_rev = NULL, updated_at = ?
           WHERE project_id = ? AND cas_version = ? AND active_attempt_id IS NULL`,
        )
        .run(expectedCasVersion, now, projectId, expectedCasVersion);
    });
  }

  /**
   * Atomically increments `worker_epoch`, fences any orphaned in-flight `active_attempt_id`
   * (preserving `'committed'` if it crashed post-commit before workspace sync!), and sets
   * `pending_sync_source_rev` to the authoritative committed revision / baseline.
   */
  bumpWorkerEpoch(projectId: string): number {
    return this.runTransaction(() => {
      const sync = this.getProjectSyncState(projectId);
      if (!sync) {
        throw new Error(`Project not found: ${projectId}`);
      }
      const now = new Date().toISOString();
      if (sync.activeAttemptId?.startsWith("maint-") && isPidAlive(sync.activeOwnerPid)) {
        throw new LedgerConflictError(
          `Project "${projectId}" is busy with active maintenance operation "${sync.activeAttemptId}" (pid=${String(sync.activeOwnerPid)})`,
        );
      }
      let reconcileSourceRev: string | null = sync.pendingSyncSourceRev;
      if (sync.activeAttemptId && !sync.activeAttemptId.startsWith("maint-")) {
        this.db
          .prepare(
            `UPDATE attempts
             SET status = 'failed', error_code = 'WORKER_EPOCH_FENCED',
                 error_message = 'Fenced by newer worker epoch', finished_at = ?
             WHERE attempt_id = ? AND project_id = ? AND status IN ('queued','running','building','playtesting')`,
          )
          .run(now, sync.activeAttemptId, projectId);

        if (sync.previewRev !== null) {
          const rev = this.getRevision(projectId, sync.previewRev);
          reconcileSourceRev = rev?.sourceRev ?? reconcileSourceRev;
        } else if (sync.baselineSourceRev) {
          reconcileSourceRev = sync.baselineSourceRev;
        }
      }

      const res = this.db
        .prepare(
          `UPDATE projects
           SET worker_epoch = worker_epoch + 1,
               active_attempt_id = NULL,
               active_owner_pid = NULL,
               pending_sync_source_rev = ?,
               updated_at = ?
           WHERE project_id = ?`,
        )
        .run(reconcileSourceRev, now, projectId);
      if (res.changes !== 1) {
        throw new Error(`Project not found: ${projectId}`);
      }
      const row = this.db
        .prepare(`SELECT worker_epoch FROM projects WHERE project_id = ?`)
        .get(projectId) as { worker_epoch: number };
      return Number(row.worker_epoch);
    });
  }

  beginOrReplayAttempt(rawCommand: TurnCommand, attemptId: string): BeginOrReplayResult {
    const command = TurnCommandSchema.parse(rawCommand);
    const fingerprint = fingerprintTurnCommand(command);

    return this.runTransaction(() => {
      const existing = this.getAttemptByCommandId(command.commandId);
      if (existing) {
        if (existing.requestFingerprint !== fingerprint) {
          throw new CommandPayloadMismatchError(command.commandId);
        }
        const revision =
          existing.committedRevision !== undefined
            ? (this.getRevision(existing.projectId, existing.committedRevision) ?? undefined)
            : undefined;
        return {
          replayed: true,
          attempt: existing,
          ...(revision ? { revision } : {}),
        };
      }

      if (Date.now() > Date.parse(command.expiresAt)) {
        throw new LedgerConflictError(`Command ${command.commandId} expired at ${command.expiresAt}`);
      }

      const sync = this.getProjectSyncState(command.projectId);
      if (!sync) {
        throw new Error(`Project not found: ${command.projectId}`);
      }
      if (sync.activeAttemptId !== null) {
        throw new LedgerConflictError(
          `Project "${command.projectId}" already has active attempt "${sync.activeAttemptId}" holding write authority`,
        );
      }
      if (sync.workerEpoch !== command.workerEpoch) {
        throw new LedgerConflictError(
          `Stale workerEpoch: expected ${sync.workerEpoch}, got ${command.workerEpoch}`,
        );
      }
      const currentRev = sync.previewRev ?? 0;
      if (currentRev !== command.expectedRevision) {
        throw new LedgerConflictError(
          `Revision CAS conflict: current preview_rev is ${currentRev}, command expected ${command.expectedRevision}`,
        );
      }
      if (sync.casVersion !== command.expectedCasVersion) {
        throw new LedgerConflictError(
          `Monotonic CAS conflict (ABA guard): current cas_version is ${sync.casVersion}, command expected ${command.expectedCasVersion}`,
        );
      }

      const gameplayMode = this.getProjectPolicy(command.projectId)?.profile.gameplayMode ?? "action";
      const startedAt = new Date().toISOString();
      const attemptPrompt =
        (command.kind === "create" || command.kind === "edit") && typeof command.prompt === "string" && command.prompt.trim()
          ? command.prompt.trim()
          : null;
      this.db
        .prepare(
          `INSERT INTO attempts (
            attempt_id, command_id, request_fingerprint, project_id,
            base_revision, base_cas_version, worker_epoch, kind, status, prompt,
            expected_gameplay_mode, started_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)`,
        )
        .run(
          attemptId,
          command.commandId,
          fingerprint,
          command.projectId,
          command.expectedRevision,
          command.expectedCasVersion,
          command.workerEpoch,
          command.kind,
          attemptPrompt,
          gameplayMode,
          startedAt,
        );

      const claim = this.db
        .prepare(
          `UPDATE projects
           SET active_attempt_id = ?, active_owner_pid = ?, updated_at = ?
           WHERE project_id = ? AND active_attempt_id IS NULL AND worker_epoch = ? AND cas_version = ?`,
        )
        .run(
          attemptId,
          process.pid,
          startedAt,
          command.projectId,
          command.workerEpoch,
          command.expectedCasVersion,
        );
      if (claim.changes !== 1) {
        throw new LedgerConflictError(`Failed to acquire exclusive write lease for ${command.projectId}`);
      }

      return {
        replayed: false,
        attempt: {
          attemptId,
          commandId: command.commandId,
          requestFingerprint: fingerprint,
          projectId: command.projectId,
          baseRevision: command.expectedRevision,
          baseCasVersion: command.expectedCasVersion,
          workerEpoch: command.workerEpoch,
          kind: command.kind,
          status: "running",
          ...(attemptPrompt ? { prompt: attemptPrompt } : {}),
          startedAt,
        },
      };
    });
  }

  beginAttempt(rawCommand: TurnCommand, attemptId: string): AttemptRecord {
    const res = this.beginOrReplayAttempt(rawCommand, attemptId);
    if (res.replayed) {
      throw new DuplicateCommandError(rawCommand.commandId, res.attempt);
    }
    return res.attempt;
  }

  /**
   * Binds the sealed candidate `(sourceRev, artifactDigestHex, seed, startSceneId)` onto the
   * active attempt BEFORE playtest so `commitVerifiedRevision` enforces exact source<->artifact binding!
   */
  recordAttemptBuildCandidate(params: {
    projectId: string;
    attemptId: string;
    expectedWorkerEpoch: number;
    sourceRev: string;
    artifactDigestHex: string;
    seed: number;
    startSceneId: string;
  }): void {
    this.runTransaction(() => {
      this.assertActiveLease(params.projectId, params.attemptId, params.expectedWorkerEpoch);
      const upd = this.db
        .prepare(
          `UPDATE attempts
           SET status = 'playtesting',
               candidate_source_rev = ?,
               candidate_digest_hex = ?,
               expected_seed = ?,
               expected_scene_id = ?
           WHERE attempt_id = ?
             AND project_id = ?
             AND worker_epoch = ?
             AND status IN ('queued','running','building','playtesting')`,
        )
        .run(
          params.sourceRev,
          params.artifactDigestHex,
          params.seed,
          params.startSceneId,
          params.attemptId,
          params.projectId,
          params.expectedWorkerEpoch,
        );
      if (upd.changes !== 1) {
        throw new LedgerConflictError(
          `Failed to bind built candidate to attempt "${params.attemptId}"`,
        );
      }
    });
  }

  getAttemptByCommandId(commandId: string): AttemptRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM attempts WHERE command_id = ?`)
      .get(commandId) as Record<string, unknown> | undefined;
    return row ? mapAttemptRow(row) : null;
  }

  getCommittedAttemptByCommandBase(projectId: string, commandId: string): AttemptRecord | null {
    const retryPrefix = commandId + "-r";
    // Binary bounds preserve exact prefix matching and keep SQLite on the command index.
    const retryEnd = commandId + "-s";
    const retryPattern = retryPrefix.replace(/[!%_]/g, "!$&") + "%";
    const row = this.db
      .prepare(
        `SELECT * FROM attempts
         WHERE project_id = $projectId
           AND status = 'committed' AND committed_revision IS NOT NULL
           AND command_id >= $commandId AND command_id < $retryEnd
           AND (command_id = $commandId OR
                (command_id >= $retryPrefix AND command_id LIKE $retryPattern ESCAPE '!'))
         ORDER BY started_at DESC, command_id DESC LIMIT 1`,
      )
      .get({ projectId, commandId, retryPrefix, retryEnd, retryPattern }) as
      | Record<string, unknown>
      | undefined;
    return row ? mapAttemptRow(row) : null;
  }

  listAttempts(projectId: string, limit = 50): AttemptRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM attempts WHERE project_id = ? ORDER BY started_at DESC LIMIT ?`)
      .all(projectId, limit) as Record<string, unknown>[];
    return rows.map(mapAttemptRow);
  }

  getLatestInterruptedTurn(projectId: string): {
    attemptId: string;
    kind: "create" | "edit";
    status: "cancelled" | "failed" | "rejected";
    baseRevision: number;
    baseCasVersion?: number;
    baseSourceRev?: string;
    candidateSourceRev?: string;
    prompt: string;
    errorCode?: string;
    errorMessage?: string;
    startedAt: string;
    finishedAt?: string;
  } | null {
    const row = this.db
      .prepare(
        `SELECT attempt_id, kind, status, base_revision, base_cas_version,
                failure_base_source_rev, candidate_source_rev,
                prompt, error_code, error_message, started_at, finished_at
         FROM attempts
         WHERE project_id = ? AND kind IN ('create', 'edit')
         ORDER BY started_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(projectId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const status = String(row.status);
    const prompt = typeof row.prompt === "string" ? row.prompt.trim() : "";
    const errorCode = typeof row.error_code === "string" ? row.error_code : undefined;
    const baseSourceRev =
      typeof row.failure_base_source_rev === "string" && row.failure_base_source_rev.trim()
        ? row.failure_base_source_rev.trim()
        : undefined;
    const candidateSourceRev =
      typeof row.candidate_source_rev === "string" && row.candidate_source_rev.trim()
        ? row.candidate_source_rev.trim()
        : undefined;
    const hasSavedCandidate = Boolean(baseSourceRev && candidateSourceRev);
    const isInterrupted =
      status === "cancelled" ||
      (status === "failed" &&
        ((errorCode !== undefined && /cancel|interrupt|crash|stale|recover|abort/i.test(errorCode)) ||
          (hasSavedCandidate && errorCode === "TURN_ERROR")));
    if (!isInterrupted || !prompt) return null;
    return {
      attemptId: String(row.attempt_id),
      kind: String(row.kind) === "create" ? "create" : "edit",
      status: status === "cancelled" ? "cancelled" : "failed",
      baseRevision: Number(row.base_revision),
      ...(baseSourceRev && candidateSourceRev
        ? {
            baseCasVersion: Number(row.base_cas_version),
            baseSourceRev,
            candidateSourceRev,
          }
        : {}),
      prompt,
      ...(errorCode ? { errorCode } : {}),
      ...(typeof row.error_message === "string" && row.error_message.trim()
        ? { errorMessage: sanitizeCreatorDisplayText(row.error_message, true) }
        : {}),
      startedAt: String(row.started_at),
      ...(typeof row.finished_at === "string" ? { finishedAt: row.finished_at } : {}),
    };
  }

  getFailedCandidate(projectId: string, attemptId: string): (FailedCandidateBaseline & {
    candidateSourceRev: string;
    errorCode: string | null;
  }) | null {
    const row = this.db.prepare(`
      SELECT base_revision, base_cas_version, failure_base_source_rev, candidate_source_rev, error_code
      FROM attempts
      WHERE project_id = ? AND attempt_id = ? AND status IN ('failed', 'rejected', 'cancelled')
        AND failure_base_source_rev IS NOT NULL AND candidate_source_rev IS NOT NULL
    `).get(projectId, attemptId);
    return row ? {
      attemptId,
      baseRevision: Number(row.base_revision),
      baseCasVersion: Number(row.base_cas_version),
      baseSourceRev: String(row.failure_base_source_rev),
      candidateSourceRev: String(row.candidate_source_rev),
      errorCode: row.error_code === null ? null : String(row.error_code),
    } : null;
  }

  listRecentLockedCandidateSourceRevs(projectId: string): string[] {
    return this.db.prepare(`
      SELECT DISTINCT candidate_source_rev
      FROM attempts
      WHERE project_id = ? AND error_code = 'LOCKED_RULE_VIOLATION'
        AND failure_base_source_rev IS NOT NULL AND candidate_source_rev IS NOT NULL
      ORDER BY finished_at DESC LIMIT 16
    `).all(projectId).map((row) => String(row.candidate_source_rev));
  }

  listRecentResumableCandidateSourceRevs(projectId: string): string[] {
    return this.db.prepare(`
      SELECT DISTINCT candidate_source_rev
      FROM attempts
      WHERE project_id = ? AND status IN ('failed', 'rejected', 'cancelled')
        AND failure_base_source_rev IS NOT NULL AND candidate_source_rev IS NOT NULL
      ORDER BY finished_at DESC LIMIT 16
    `).all(projectId).map((row) => String(row.candidate_source_rev));
  }

  finishAttemptUnsuccessful(params: {
    projectId: string;
    attemptId: string;
    commandId: string;
    expectedRevision: number;
    expectedCasVersion: number;
    expectedWorkerEpoch: number;
    status: Extract<TurnStatus, "rejected" | "failed" | "cancelled">;
    candidateDigestHex?: string;
    failureCandidate?: { baseSourceRev: string; candidateSourceRev: string };
    evidence?: PlaytestEvidence;
    pendingSyncSourceRev?: string | null;
    errorCode: string;
    errorMessage: string;
  }): void {
    this.runTransaction(() => {
      const now = new Date().toISOString();
      let evidenceId: string | null = null;
      if (params.evidence) {
        const parsedEv = PlaytestEvidenceSchema.parse(params.evidence);
        evidenceId = parsedEv.evidenceId;
        this.insertEvidenceImmutable(params.projectId, params.attemptId, parsedEv);
      }

      const upd = this.db
        .prepare(
          `UPDATE attempts
           SET status = ?, candidate_digest_hex = COALESCE(?, candidate_digest_hex), evidence_id = ?,
               candidate_source_rev = COALESCE(?, candidate_source_rev), failure_base_source_rev = ?,
               error_code = ?, error_message = ?, finished_at = ?
           WHERE attempt_id = ?
             AND project_id = ?
             AND command_id = ?
             AND status IN ('queued','running','building','playtesting')
             AND base_revision = ?
             AND base_cas_version = ?
             AND worker_epoch = ?`,
        )
        .run(
          params.status,
          params.candidateDigestHex ?? null,
          evidenceId,
          params.failureCandidate?.candidateSourceRev ?? null,
          params.failureCandidate?.baseSourceRev ?? null,
          params.errorCode,
          sanitizeCreatorDisplayText(params.errorMessage, true),
          now,
          params.attemptId,
          params.projectId,
          params.commandId,
          params.expectedRevision,
          params.expectedCasVersion,
          params.expectedWorkerEpoch,
        );
      if (upd.changes !== 1) {
        throw new LedgerConflictError(
          `Refused to transition attempt "${params.attemptId}" (already finalized, wrong project/command, or stale epoch/CAS)`,
        );
      }

      const rel = this.db
        .prepare(
          `UPDATE projects
           SET active_attempt_id = NULL,
               active_owner_pid = NULL,
               pending_sync_source_rev = COALESCE(?, pending_sync_source_rev),
               updated_at = ?
           WHERE project_id = ? AND active_attempt_id = ? AND worker_epoch = ?`,
        )
        .run(
          params.pendingSyncSourceRev ?? null,
          now,
          params.projectId,
          params.attemptId,
          params.expectedWorkerEpoch,
        );
      if (rel.changes !== 1) {
        throw new LedgerConflictError(
          `Failed to release write lease for project "${params.projectId}" (attempt=${params.attemptId})`,
        );
      }
    });
  }

  private verifyVisualAssessmentFiles(evidence: PlaytestEvidence, attemptId?: string): void {
    const viewports = evidence.visualAssessment?.viewportEvidence;
    if (!viewports?.length) return;
    const root = path.join(path.dirname(this.dbPath), "cas");
    for (const view of viewports) {
      for (const frame of [view.playing, view.action]) {
        const dir = frame && /^evidence\/([^/]+)\//.exec(frame.path)?.[1];
        if (!frame || this.dbPath === ":memory:" || !dir) {
          throw new PromotionGateError("Visual assessment screenshot is outside the project's evidence store");
        }
        if (attemptId && dir !== attemptId &&
            (!dir.startsWith(attemptId + "-r") || !/^\d+$/.test(dir.slice(attemptId.length + 2)))) {
          throw new PromotionGateError("Visual assessment screenshot is outside this attempt's evidence directory");
        }
        const file = path.join(root, frame.path);
        try {
          assertNoSymlinkPathSync(file, { leaf: "file" });
          const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK);
          try {
            const stat = fstatSync(fd);
            if (!stat.isFile() || stat.size <= 0 || stat.size > 64 * 1024 * 1024) {
              throw new Error("Screenshot must be a nonempty, bounded regular file");
            }
            const png = readFileSync(fd);
            if (sha256Hex(png) !== frame.sha256Hex) {
              throw new Error("Screenshot content does not match its SHA-256 digest");
            }
            decodeStandardPngRgba(png);
          } finally {
            closeSync(fd);
          }
        } catch (error) {
          throw new PromotionGateError(`Visual assessment screenshot verification failed for ${view.viewportId} (${frame.path}): ${String(error)}`);
        }
      }
    }
  }

  private verifyUiCraftFiles(evidence: PlaytestEvidence, profile: PlaytestProfile, attemptId?: string): void {
    if (profile.uiCraftProfile !== "fighting-ui-v1") return;
    const uiCraft = resolveCanonicalUiCraftReport(evidence, {
      expectedArtifactDigestHex: evidence.artifactDigestHex,
      requireExplicitDigest: true,
    });
    if (!uiCraft || this.dbPath === ":memory:") {
      throw new PromotionGateError("Fighting UI promotion requires verified PNGs in the project's evidence store");
    }
    const root = path.join(path.dirname(this.dbPath), "cas");
    const verified = new Map<string, string>();
    const verifyFile = (relPath: string, expectedSha256Hex: string, label: string): void => {
      const normalized = assertSafeRelativePosixPath(relPath);
      const cached = verified.get(normalized);
      if (cached !== undefined) {
        if (cached !== expectedSha256Hex) {
          throw new PromotionGateError(`UI craft PNG digest mismatch for ${label} (${normalized})`);
        }
        return;
      }
      const dir = /^evidence\/([^/]+)\//.exec(normalized)?.[1];
      if (!dir) {
        throw new PromotionGateError(`UI craft screenshot for ${label} is outside the project's evidence store`);
      }
      if (
        attemptId &&
        dir !== attemptId &&
        (!dir.startsWith(attemptId + "-r") || !/^\d+$/.test(dir.slice(attemptId.length + 2)))
      ) {
        throw new PromotionGateError(`UI craft screenshot for ${label} is outside this attempt's evidence directory`);
      }
      const file = path.join(root, normalized);
      try {
        assertNoSymlinkPathSync(file, { leaf: "file" });
        const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK);
        try {
          const stat = fstatSync(fd);
          if (!stat.isFile() || stat.size <= 0 || stat.size > 64 * 1024 * 1024) {
            throw new Error("Screenshot must be a nonempty, bounded regular file");
          }
          const png = readFileSync(fd);
          const actualSha = sha256Hex(png);
          if (actualSha !== expectedSha256Hex) {
            throw new Error("Screenshot content does not match its SHA-256 digest");
          }
          decodeStandardPngRgba(png);
          verified.set(normalized, actualSha);
        } finally {
          closeSync(fd);
        }
      } catch (error) {
        throw new PromotionGateError(`UI craft screenshot verification failed for ${label} (${normalized}): ${String(error)}`);
      }
    };

    for (const vp of uiCraft.viewports) {
      for (const frame of vp.frames ?? []) {
        verifyFile(frame.path, frame.sha256Hex, `${vp.viewportId}/${vp.phase}/${frame.role}`);
      }
      for (const measurement of vp.measurements ?? []) {
        if (measurement.screenshotRef && measurement.screenshotSha256Hex) {
          verifyFile(measurement.screenshotRef, measurement.screenshotSha256Hex, `${vp.viewportId}/${measurement.id}`);
        }
      }
    }
  }

  private verifyFastSmokeFrame(evidence: PlaytestEvidence, profile: PlaytestProfile, attemptId?: string): void {
    const viewport = resolveFastSmokeViewport(profile);
    const frame = evidence.assertions.find((a) => a.id === "fast_smoke_render" && a.viewportId === viewport.id);
    this.verifyViewportPng(frame?.screenshotPath, frame?.screenshotSha256Hex, viewport, "Fast smoke", attemptId);
  }

  private verifyTerminalFrames(evidence: PlaytestEvidence, profile: PlaytestProfile, attemptId?: string): void {
    if (profile.terminalPlaytest?.kind !== "finite" && evidence.terminalPlaytest?.kind !== "finite") return;
    for (const run of evidence.terminalEvidence ?? []) {
      const viewport = profile.viewports.find((view) => view.id === run.viewportId);
      if (!viewport) throw new PromotionGateError(`Unexpected terminal evidence viewport: ${run.viewportId}`);
      this.verifyViewportPng(run.beforeScreenshotPath, run.beforeScreenshotSha256Hex, viewport, "Terminal before-input", attemptId);
      this.verifyViewportPng(run.outcomeScreenshotPath, run.outcomeScreenshotSha256Hex, viewport, "Terminal outcome", attemptId);
      this.verifyViewportPng(run.postRestartScreenshotPath, run.postRestartScreenshotSha256Hex, viewport, "Terminal restart", attemptId);
    }
  }

  private verifyViewportPng(
    screenshotPath: string | undefined,
    digest: string | undefined,
    viewport: Pick<PlaytestProfile["viewports"][number], "id" | "width" | "height">,
    label: string,
    attemptId?: string,
  ): void {
    try {
      if (this.dbPath === ":memory:" || !screenshotPath || !digest) {
        throw new Error("Missing digest-bound PNG");
      }
      const relative = assertSafeRelativePosixPath(screenshotPath);
      const [dir, owner] = relative.split("/");
      if (dir !== "evidence" || !owner || (attemptId && owner !== attemptId &&
          !(owner.startsWith(`${attemptId}-r`) && /^\d+$/.test(owner.slice(attemptId.length + 2))))) {
        throw new Error("PNG does not belong to this playtest attempt");
      }
      const bytes = readBoundedCasFileSync(path.join(path.dirname(this.dbPath), "cas", relative), 64 * 1024 * 1024);
      if (sha256Hex(bytes) !== digest) throw new Error("PNG digest mismatch");
      const png = decodeStandardPngRgba(bytes);
      if (png.width !== viewport.width || png.height !== viewport.height) {
        throw new Error(`PNG dimensions ${png.width}x${png.height} do not match ${viewport.width}x${viewport.height}`);
      }
    } catch (err) {
      throw new PromotionGateError(`${label} screenshot verification failed for ${viewport.id}: ${String(err)}`);
    }
  }

  /**
   * Single authoritative SQLite WAL (`synchronous=FULL`) commit entry:
   * - Reads trusted `PlaytestProfile` & `expectedSuiteVersion` strictly from DB (`projects`)
   * - Reads the candidate digest, source, scenario and gameplay mode bound in `attempts`
   * - Runs `evaluatePromotionGate` against DB-trusted policy (caller CANNOT weaken gate!)
   * - Commits revision + evidence + session snapshot while RETAINING `active_attempt_id` & setting
   *   `pending_sync_source_rev = sourceRev` until caller finishes lease-protected `completeWorkspaceSync`!
   */
  /**
   * Walks `revision`'s `parentRevision` chain back to the most recent DB-verified
   * `gameplay_verified` revision, counting consecutive fast-track tweaks along the way.
   * Fails closed on missing/failed/non-promotable evidence or policy/suite/mode drift.
   */
  getFastTrackDriftStatus(
    projectId: string,
    revision: number | null,
    currentPolicyHash?: string,
  ): FastTrackDriftStatus {
    if (revision === null || revision <= 0) {
      return {
        hasVerifiedAncestor: false,
        lastFullRevision: null,
        lastFullSourceRev: null,
        consecutiveFastTweaks: 0,
      };
    }
    const policy = this.getProjectPolicy(projectId);
    if (currentPolicyHash !== undefined) {
      if (!policy || computeProjectPolicyHash(policy) !== currentPolicyHash) {
        return {
          hasVerifiedAncestor: false,
          lastFullRevision: null,
          lastFullSourceRev: null,
          consecutiveFastTweaks: 0,
        };
      }
    }

    const visited = new Set<number>();
    let cur: number | null = revision;
    let consecutiveFastTweaks = 0;

    while (cur !== null && cur > 0 && !visited.has(cur)) {
      visited.add(cur);
      const rev = this.getRevision(projectId, cur);
      if (!rev) {
        return {
          hasVerifiedAncestor: false,
          lastFullRevision: null,
          lastFullSourceRev: null,
          consecutiveFastTweaks,
        };
      }
      const evRow = this.db
        .prepare(
          `SELECT project_id, artifact_digest_hex, verification_level, promotable, evidence_json
           FROM playtest_evidence WHERE evidence_id = ?`,
        )
        .get(rev.evidenceId) as
        | {
            project_id: string;
            artifact_digest_hex: string;
            verification_level: string;
            promotable: number;
            evidence_json: string;
          }
        | undefined;
      if (
        !evRow ||
        evRow.project_id !== projectId ||
        evRow.artifact_digest_hex !== rev.artifactDigestHex ||
        evRow.promotable !== 1 ||
        evRow.verification_level === "failed"
      ) {
        return {
          hasVerifiedAncestor: false,
          lastFullRevision: null,
          lastFullSourceRev: null,
          consecutiveFastTweaks,
        };
      }
      if (evRow.verification_level === "gameplay_verified" && rev.needsFullShipCheck !== true) {
        if (policy) {
          try {
            const parsedEv = PlaytestEvidenceSchema.parse(JSON.parse(evRow.evidence_json));
            const policyProfile = withExplicitGameplayMode(policy.profile);
            const profile = this.dbPath === ":memory:" ? policyProfile : buildPlaytestProfileWithDesignProbes(
              policyProfile,
              readCommitDesign(openSourceSnapshotForCommit(path.join(path.dirname(this.dbPath), "cas"), rev.sourceRev)),
            );
            if (
              parsedEv.verificationLevel !== "gameplay_verified" ||
              !evaluatePromotionGate(parsedEv, profile, {
                artifactDigestHex: rev.artifactDigestHex,
                testSuiteVersion: policy.expectedSuiteVersion,
                seed: parsedEv.seed,
                startSceneId: parsedEv.startSceneId,
              }).promotable
            ) {
              return {
                hasVerifiedAncestor: false,
                lastFullRevision: null,
                lastFullSourceRev: null,
                consecutiveFastTweaks,
              };
            }
          } catch {
            return {
              hasVerifiedAncestor: false,
              lastFullRevision: null,
              lastFullSourceRev: null,
              consecutiveFastTweaks,
            };
          }
        }
        return {
          hasVerifiedAncestor: true,
          lastFullRevision: rev.revision,
          lastFullSourceRev: rev.sourceRev,
          consecutiveFastTweaks,
        };
      }
      consecutiveFastTweaks += 1;
      cur = rev.parentRevision;
    }
    return {
      hasVerifiedAncestor: false,
      lastFullRevision: null,
      lastFullSourceRev: null,
      consecutiveFastTweaks,
    };
  }

  /**
   * Returns true iff `revision` (or an ancestor in its `parentRevision` chain) has
   * SQLite-stored `gameplay_verified` promotable playtest evidence. Used as the DB-authoritative
   * guard for fast-track smoke promotions so v1 and unverified lineages can NEVER weaken the gate.
   */
  hasFullGateVerifiedAncestor(projectId: string, revision: number | null): boolean {
    return this.getFastTrackDriftStatus(projectId, revision).hasVerifiedAncestor;
  }

  /**
   * Durably persists a failed on-demand full ship verification against an existing revision so
   * Share/Publish and subsequent fast-track lineage checks NEVER mistake a failed ship check
   * for an earlier `boot_smoke_only` pass.
   */
  recordFailedShipVerification(params: {
    projectId: string;
    revision: number;
    evidence: PlaytestEvidence;
    attemptId?: string;
    lease: { leaseId: string; workerEpoch: number };
  }): RevisionRecord {
    const rawEvidence = PlaytestEvidenceSchema.parse(params.evidence);
    return this.runTransaction(() => {
      this.assertActiveLease(params.projectId, params.lease.leaseId, params.lease.workerEpoch);
      const rev = this.getRevision(params.projectId, params.revision);
      if (!rev) {
        throw new Error(`Revision v${params.revision} not found for project ${params.projectId}`);
      }
      if (rawEvidence.artifactDigestHex !== rev.artifactDigestHex) {
        throw new PromotionGateError(
          `Failed ship verification evidence digest (${rawEvidence.artifactDigestHex}) does not match v${params.revision} (${rev.artifactDigestHex})`,
        );
      }
      const failedEvidence = PlaytestEvidenceSchema.parse({
        ...rawEvidence,
        verificationLevel: "failed",
        promotable: false,
        verificationTrack: "full_gate",
        needsFullShipCheck: true,
      });
      this.insertEvidenceImmutable(
        params.projectId,
        params.attemptId ?? `ship-fail-v${rev.revision}-${failedEvidence.evidenceId}`,
        failedEvidence,
      );
      this.db
        .prepare(
          `UPDATE revisions
           SET evidence_id = ?, verification_track = 'full_gate', needs_full_ship_check = 1
           WHERE project_id = ? AND revision = ?`,
        )
        .run(failedEvidence.evidenceId, params.projectId, params.revision);
      const updated = this.getRevision(params.projectId, params.revision);
      if (!updated) {
        throw new Error(`Revision v${params.revision} disappeared during failed ship verification`);
      }
      return updated;
    });
  }

  /**
   * Records an on-demand full-gate (`gameplay_verified`) ship check for an already committed
   * revision's exact sealed artifact, clearing `needsFullShipCheck` once the DB-trusted strict
   * promotion gate approves it.
   */
  recordFullShipVerification(params: {
    projectId: string;
    revision: number;
    evidence: PlaytestEvidence;
    seed: number;
    startSceneId: string;
    attemptId?: string;
    expectedTestSuiteVersion?: string;
    lease: { leaseId: string; workerEpoch: number };
  }): RevisionRecord {
    const evidence = PlaytestEvidenceSchema.parse(params.evidence);
    return this.runTransaction(() => {
      this.assertActiveLease(params.projectId, params.lease.leaseId, params.lease.workerEpoch);
      const policy = this.getProjectPolicy(params.projectId);
      if (!policy) {
        throw new PromotionGateError(
          `Project "${params.projectId}" has no trusted DB PlaytestPolicy registered; refusing ship verification`,
        );
      }
      if (
        params.expectedTestSuiteVersion &&
        params.expectedTestSuiteVersion !== policy.expectedSuiteVersion
      ) {
        throw new PromotionGateError(
          `Caller testSuiteVersion (${params.expectedTestSuiteVersion}) conflicts with DB-trusted policy (${policy.expectedSuiteVersion})`,
        );
      }
      const rev = this.getRevision(params.projectId, params.revision);
      if (!rev) {
        throw new Error(`Revision v${params.revision} not found for project ${params.projectId}`);
      }
      const expectedGameplayMode = policy.profile.gameplayMode ?? "action";
      const profile = buildPlaytestProfileWithDesignProbes(
        policy.profile,
        readCommitDesign(openSourceSnapshotForCommit(path.join(path.dirname(this.dbPath), "cas"), rev.sourceRev)),
      );
      const gate = evaluatePromotionGate(evidence, profile, {
        artifactDigestHex: rev.artifactDigestHex,
        testSuiteVersion: policy.expectedSuiteVersion,
        seed: params.seed,
        startSceneId: params.startSceneId,
        gameplayMode: expectedGameplayMode,
        allowFastTrackSmoke: false,
      });
      if (!gate.promotable || evidence.verificationLevel !== "gameplay_verified") {
        const detail = gate.reasons.length
          ? gate.reasons.join("; ")
          : `verificationLevel=${evidence.verificationLevel} does not satisfy full ship gate`;
        throw new PromotionGateError(`Full ship verification rejected v${params.revision}: ${detail}`);
      }
      this.verifyVisualAssessmentFiles(evidence, params.attemptId);
      this.verifyUiCraftFiles(evidence, profile, params.attemptId);
      this.verifyTerminalFrames(evidence, profile, params.attemptId);
      const normalizedEvidence = PlaytestEvidenceSchema.parse({
        ...evidence,
        verificationTrack: "full_gate",
        needsFullShipCheck: false,
      });
      this.insertEvidenceImmutable(
        params.projectId,
        params.attemptId ?? `ship-v${rev.revision}-${normalizedEvidence.evidenceId}`,
        normalizedEvidence,
      );
      this.db
        .prepare(
          `UPDATE revisions
           SET evidence_id = ?, verification_track = 'full_gate', needs_full_ship_check = 0
           WHERE project_id = ? AND revision = ?`,
        )
        .run(normalizedEvidence.evidenceId, params.projectId, params.revision);
      const updated = this.getRevision(params.projectId, params.revision);
      if (!updated) throw new Error(`Revision v${params.revision} disappeared during ship verification`);
      return updated;
    });
  }

  commitVerifiedRevision(params: {
    projectId: string;
    attemptId: string;
    commandId: string;
    expectedRevision: number;
    expectedCasVersion: number;
    expectedWorkerEpoch: number;
    sourceRev: string;
    artifactDigestHex: string;
    artifactDigestLabel: string;
    evidence: PlaytestEvidence;
    reuseParentEvidence?: boolean;
    /** Authorizes fast-track smoke promotion ONLY when SQLite confirms a gameplay_verified ancestor revision exists within drift budget. */
    allowFastTrackSmoke?: boolean;
    sessionSnapshot: SessionSnapshot;
    visibleChat?: readonly ChatHistoryItem[];
    summary: string;
    /** Optional cross-check only; authoritative policy is ALWAYS loaded from DB! */
    expectedTestSuiteVersion?: string;
  }): { revision: RevisionRecord; nextCasVersion: number } {
    const evidence = PlaytestEvidenceSchema.parse(params.evidence);
    const snapshot = SessionSnapshotSchema.parse(params.sessionSnapshot);

    return this.runTransaction(() => {
      const policy = this.getProjectPolicy(params.projectId);
      if (!policy) {
        throw new PromotionGateError(
          `Project "${params.projectId}" has no trusted DB PlaytestPolicy registered; refusing commit`,
        );
      }
      if (
        params.expectedTestSuiteVersion &&
        params.expectedTestSuiteVersion !== policy.expectedSuiteVersion
      ) {
        throw new PromotionGateError(
          `Caller testSuiteVersion (${params.expectedTestSuiteVersion}) conflicts with DB-trusted policy (${policy.expectedSuiteVersion})`,
        );
      }

      const sync = this.getProjectSyncState(params.projectId);
      if (!sync) throw new Error(`Project not found: ${params.projectId}`);
      if (sync.activeAttemptId !== params.attemptId) {
        throw new LedgerConflictError(
          `Attempt "${params.attemptId}" does not hold write authority for project "${params.projectId}" (holder=${String(sync.activeAttemptId)})`,
        );
      }
      if (sync.workerEpoch !== params.expectedWorkerEpoch) {
        throw new LedgerConflictError(
          `Stale workerEpoch on commit: current=${sync.workerEpoch}, expected=${params.expectedWorkerEpoch}`,
        );
      }
      const currentPreview = sync.previewRev ?? 0;
      if (currentPreview !== params.expectedRevision) {
        throw new LedgerConflictError(
          `Preview CAS conflict on commit: current=${currentPreview}, expected=${params.expectedRevision}`,
        );
      }
      if (sync.casVersion !== params.expectedCasVersion) {
        throw new LedgerConflictError(
          `Monotonic CAS conflict on commit: current=${sync.casVersion}, expected=${params.expectedCasVersion}`,
        );
      }

      // Verify attempt-bound candidate sourceRev / artifactDigestHex / seed / sceneId from DB!
      const attRow = this.db
        .prepare(
          `SELECT candidate_source_rev, candidate_digest_hex, expected_seed, expected_scene_id, expected_gameplay_mode
           FROM attempts
           WHERE attempt_id = ? AND project_id = ? AND command_id = ? AND worker_epoch = ?`,
        )
        .get(
          params.attemptId,
          params.projectId,
          params.commandId,
          params.expectedWorkerEpoch,
        ) as
        | {
            candidate_source_rev: string | null;
            candidate_digest_hex: string | null;
            expected_seed: number | null;
            expected_scene_id: string | null;
            expected_gameplay_mode: string | null;
          }
        | undefined;
      if (
        !attRow ||
        !attRow.candidate_source_rev ||
        !attRow.candidate_digest_hex ||
        attRow.expected_seed === null ||
        !attRow.expected_scene_id
      ) {
        throw new PromotionGateError(
          `Attempt "${params.attemptId}" has no DB-bound build candidate; call recordAttemptBuildCandidate first`,
        );
      }
      if (attRow.candidate_source_rev !== params.sourceRev) {
        throw new PromotionGateError(
          `sourceRev mismatch vs attempt build candidate: commit=${params.sourceRev}, built=${attRow.candidate_source_rev}`,
        );
      }
      if (attRow.candidate_digest_hex !== params.artifactDigestHex) {
        throw new PromotionGateError(
          `artifactDigestHex mismatch vs attempt build candidate: commit=${params.artifactDigestHex}, built=${attRow.candidate_digest_hex}`,
        );
      }

      const expectedGameplayMode = policy.profile.gameplayMode ?? "action";
      if (attRow.expected_gameplay_mode !== expectedGameplayMode) {
        throw new PromotionGateError("Attempt gameplay mode is missing or conflicts with DB-trusted policy");
      }

      const parentRev = sync.previewRev;
      const dbFastTrackAuthorized = evidence.verificationLevel === "boot_smoke_only" &&
        (params.allowFastTrackSmoke === true || evidence.verificationTrack === "fast_tweak");
      if (dbFastTrackAuthorized) {
        if (policy.profile.uiCraftProfile === "fighting-ui-v1") {
          throw new PromotionGateError("Fast smoke promotion is forbidden for strict fighting-ui-v1 projects");
        }
        const parent = parentRev === null ? null : this.getRevision(params.projectId, parentRev);
        const drift = this.getFastTrackDriftStatus(params.projectId, parentRev);
        if (params.allowFastTrackSmoke !== true || !parent || !drift.lastFullSourceRev ||
            drift.consecutiveFastTweaks >= DEFAULT_MAX_CONSECUTIVE_FAST_TWEAKS || this.dbPath === ":memory:") {
          throw new PromotionGateError("Fast smoke requires full-gate lineage within the consecutive drift budget");
        }
        const root = path.join(path.dirname(this.dbPath), "cas");
        const candidate = openSourceSnapshotForCommit(root, attRow.candidate_source_rev);
        const previous = openSourceSnapshotForCommit(root, parent.sourceRev);
        const checkpoint = drift.lastFullSourceRev === parent.sourceRev
          ? previous : openSourceSnapshotForCommit(root, drift.lastFullSourceRev);
        const changed = listChangedSourceEntries(previous.files, candidate.files);
        const cumulative = listChangedSourceEntries(checkpoint.files, candidate.files);
        if (changed.length > MAX_FAST_TWEAK_CHANGED_FILES || cumulative.length > DEFAULT_MAX_CUMULATIVE_FAST_FILES) {
          throw new PromotionGateError("Fast smoke exceeds the changed source file budget");
        }
        if (cumulative.some((file) => !isFastTrackSourceFile(file)) || changed.some((file) => !isFastTrackSourceFile(file))) {
          throw new PromotionGateError("Fast smoke cannot promote executable or unclassified runtime changes");
        }
        const candidateDesign = readCommitDesign(candidate);
        if (readCommitGameplayMode(candidate) !== readCommitGameplayMode(previous) ||
            !canReuseParentEvidenceForDesignProbes(candidateDesign, readCommitDesign(previous)) ||
            !canReuseParentEvidenceForDesignProbes(candidateDesign, readCommitDesign(checkpoint))) {
          throw new PromotionGateError("Fast smoke cannot promote changes to gameplay mode or playtest probes");
        }
      }
      const casRoot = this.dbPath !== ":memory:" ? path.join(path.dirname(this.dbPath), "cas") : null;
      // The app uses the adjacent CAS. Older standalone ledgers may use a separate store.
      const useSealedSources = casRoot !== null && (existsSync(path.join(casRoot, "sources", attRow.candidate_source_rev, "sealed.json")) ||
        (policy.expectedSuiteVersion === PLAYTEST_SUITE_VERSION &&
          (path.basename(path.dirname(this.dbPath)) === ".pressmake" || existsSync(path.join(casRoot, "sources")))));
      const candidateCommitDesign = useSealedSources
        ? readCommitDesign(openSourceSnapshotForCommit(casRoot, attRow.candidate_source_rev))
        : null;
      const effectiveProfile = buildPlaytestProfileWithDesignProbes(policy.profile, candidateCommitDesign);
      const gate = evaluatePromotionGate(evidence, effectiveProfile, {
        artifactDigestHex: attRow.candidate_digest_hex,
        testSuiteVersion: policy.expectedSuiteVersion,
        seed: Number(attRow.expected_seed),
        startSceneId: attRow.expected_scene_id,
        gameplayMode: expectedGameplayMode,
        ...(dbFastTrackAuthorized ? { allowFastTrackSmoke: true } : {}),
      });
      if (!gate.promotable) {
        throw new PromotionGateError(
          `Authoritative DB-policy promotion gate rejected commit: ${gate.reasons.join("; ")}`,
        );
      }

      if (dbFastTrackAuthorized) {
        this.verifyFastSmokeFrame(evidence, effectiveProfile, params.reuseParentEvidence ? undefined : params.attemptId);
      }

      this.verifyVisualAssessmentFiles(evidence, params.reuseParentEvidence ? undefined : params.attemptId);
      this.verifyUiCraftFiles(evidence, effectiveProfile, params.reuseParentEvidence ? undefined : params.attemptId);
      this.verifyTerminalFrames(evidence, effectiveProfile, params.reuseParentEvidence ? undefined : params.attemptId);

      const nextRev = this.getNextRevision(params.projectId);
      const storedSnapshot = sanitizeSessionSnapshotVisibleText(
        alignSnapshotRevision(snapshot, nextRev),
        "storage",
      );
      const sanitizedSummary = sanitizeCreatorDisplayText(params.summary, true) || "Game updated.";
      let artifactSourceRev: string | undefined;
      if (params.reuseParentEvidence) {
        const parent = parentRev === null ? null : this.getRevision(params.projectId, parentRev);
        const storedEvidence = parent && this.getEvidence(parent.evidenceId);
        if (!parent || !storedEvidence || parent.artifactDigestHex !== params.artifactDigestHex ||
            canonicalJson(stripUndefinedForJson(storedEvidence)) !== canonicalJson(stripUndefinedForJson(evidence))) {
          throw new PromotionGateError("Reused evidence must match the current revision's verified artifact and evidence");
        }
        if (useSealedSources) {
          const parentCommitDesign = readCommitDesign(openSourceSnapshotForCommit(casRoot, parent.sourceRev));
          if (!canReuseParentEvidenceForDesignProbes(candidateCommitDesign, parentCommitDesign)) {
            throw new PromotionGateError("Cannot reuse parent evidence when design playtest probes changed");
          }
        }
        artifactSourceRev = parent.artifactSourceRev ?? parent.sourceRev;
      }
      const now = new Date().toISOString();

      const resolvedVerificationTrack =
        evidence.verificationTrack ??
        (evidence.verificationLevel === "boot_smoke_only" && dbFastTrackAuthorized
          ? "fast_tweak"
          : "full_gate");
      const needsFullShipCheck =
        evidence.needsFullShipCheck ??
        (evidence.verificationLevel === "boot_smoke_only" || resolvedVerificationTrack === "fast_tweak");

      const candidateRecord: RevisionRecord = RevisionRecordSchema.parse({
        revision: nextRev,
        projectId: params.projectId,
        parentRevision: parentRev,
        commandId: params.commandId,
        sourceRev: params.sourceRev,
        ...(artifactSourceRev ? { artifactSourceRev } : {}),
        artifactDigestHex: params.artifactDigestHex,
        artifactDigestLabel: params.artifactDigestLabel,
        evidenceId: evidence.evidenceId,
        piActiveLeafId: snapshot.activeLeafId,
        summary: sanitizedSummary,
        verificationTrack: resolvedVerificationTrack,
        needsFullShipCheck,
        createdAt: now,
      });

      if (!params.reuseParentEvidence) this.insertEvidenceImmutable(params.projectId, params.attemptId, evidence);

      this.db
        .prepare(
          `INSERT INTO revisions (
            project_id, revision, parent_revision, command_id, source_rev, artifact_source_rev,
            artifact_digest_hex, artifact_digest_label, evidence_id, pi_active_leaf_id, summary,
            verification_track, needs_full_ship_check, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          candidateRecord.projectId,
          candidateRecord.revision,
          candidateRecord.parentRevision,
          candidateRecord.commandId,
          candidateRecord.sourceRev,
          candidateRecord.artifactSourceRev ?? null,
          candidateRecord.artifactDigestHex,
          candidateRecord.artifactDigestLabel,
          candidateRecord.evidenceId,
          candidateRecord.piActiveLeafId,
          candidateRecord.summary,
          candidateRecord.verificationTrack ?? null,
          candidateRecord.needsFullShipCheck === undefined ? null : candidateRecord.needsFullShipCheck ? 1 : 0,
          candidateRecord.createdAt,
        );

      this.db
        .prepare(
          `INSERT INTO session_snapshots (
            project_id, revision, adapter_kind, provider, model_id,
            active_leaf_id, snapshot_json, saved_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          params.projectId,
          nextRev,
          snapshot.adapterKind,
          snapshot.provider,
          snapshot.modelId,
          snapshot.activeLeafId,
          JSON.stringify(storedSnapshot),
          snapshot.savedAt,
        );

      const live = this.getVisibleChatHead(params.projectId, LIVE_CHAT_REVISION);
      if (live || params.visibleChat) {
        const previous = live ? live.entry_id : this.ensureVisibleChatCheckpoint(params.projectId, currentPreview);
        const next = this.insertVisibleChatEntries(previous, params.visibleChat ?? []);
        this.setVisibleChatHead(params.projectId, nextRev, next);
        this.setVisibleChatHead(params.projectId, LIVE_CHAT_REVISION, next);
      }

      const attUpd = this.db
        .prepare(
          `UPDATE attempts
           SET status = 'committed', candidate_digest_hex = ?, evidence_id = ?,
               committed_revision = ?, finished_at = ?
           WHERE attempt_id = ?
             AND project_id = ?
             AND command_id = ?
             AND status IN ('queued','running','building','playtesting')
             AND base_revision = ?
             AND base_cas_version = ?
             AND worker_epoch = ?`,
        )
        .run(
          params.artifactDigestHex,
          evidence.evidenceId,
          nextRev,
          now,
          params.attemptId,
          params.projectId,
          params.commandId,
          params.expectedRevision,
          params.expectedCasVersion,
          params.expectedWorkerEpoch,
        );
      if (attUpd.changes !== 1) {
        throw new LedgerConflictError(`Failed to commit attempt "${params.attemptId}" (state mismatch)`);
      }

      // Retain active_attempt_id & set pending_sync_source_rev until completeWorkspaceSync finishes!
      const nextCas = sync.casVersion + 1;
      const projUpd = this.db
        .prepare(
          `UPDATE projects
           SET preview_rev = ?, cas_version = ?, pending_sync_source_rev = ?, updated_at = ?
           WHERE project_id = ? AND active_attempt_id = ? AND worker_epoch = ? AND cas_version = ?`,
        )
        .run(
          nextRev,
          nextCas,
          params.sourceRev,
          now,
          params.projectId,
          params.attemptId,
          params.expectedWorkerEpoch,
          params.expectedCasVersion,
        );
      if (projUpd.changes !== 1) {
        throw new LedgerConflictError(`Failed to advance project pointers for "${params.projectId}"`);
      }

      return { revision: candidateRecord, nextCasVersion: nextCas };
    });
  }

  /**
   * Atomic <100ms rollback of `preview_rev` pointer, incrementing monotonic `cas_version` (ABA guard)
   * while RETAINING `active_attempt_id` & setting `pending_sync_source_rev = target.sourceRev`
   * until `completeWorkspaceSync` finishes aligning live workspace & session!
   */
  rollbackPreviewPointer(params: {
    projectId: string;
    attemptId: string;
    commandId: string;
    targetRevision: number;
    expectedRevision: number;
    expectedCasVersion: number;
    expectedWorkerEpoch: number;
  }): { pointers: ProjectPointers; target: RevisionRecord; snapshot: SessionSnapshot } {
    return this.runTransaction(() => {
      const proj = this.getProject(params.projectId);
      const sync = this.getProjectSyncState(params.projectId);
      if (!proj || !sync) throw new Error(`Project not found: ${params.projectId}`);
      if (sync.activeAttemptId !== params.attemptId) {
        throw new LedgerConflictError(`Attempt "${params.attemptId}" does not hold write authority`);
      }
      if (sync.workerEpoch !== params.expectedWorkerEpoch) {
        throw new LedgerConflictError(`Stale workerEpoch on rollback`);
      }
      if ((sync.previewRev ?? 0) !== params.expectedRevision) {
        throw new LedgerConflictError(`Revision CAS conflict on rollback`);
      }
      if (sync.casVersion !== params.expectedCasVersion) {
        throw new LedgerConflictError(`Monotonic CAS conflict on rollback`);
      }

      const target = this.getRevision(params.projectId, params.targetRevision);
      if (!target) {
        throw new Error(`Target revision v${params.targetRevision} not found`);
      }
      const snapshot = this.getSessionSnapshot(params.projectId, params.targetRevision);
      if (!snapshot) {
        throw new Error(`Session snapshot missing for revision v${params.targetRevision}`);
      }

      const now = new Date().toISOString();
      const nextCasVersion = sync.casVersion + 1;

      const attUpd = this.db
        .prepare(
          `UPDATE attempts
           SET status = 'committed', committed_revision = ?, finished_at = ?
           WHERE attempt_id = ?
             AND project_id = ?
             AND command_id = ?
             AND status IN ('queued','running','building','playtesting')
             AND base_revision = ?
             AND base_cas_version = ?
             AND worker_epoch = ?`,
        )
        .run(
          params.targetRevision,
          now,
          params.attemptId,
          params.projectId,
          params.commandId,
          params.expectedRevision,
          params.expectedCasVersion,
          params.expectedWorkerEpoch,
        );
      if (attUpd.changes !== 1) {
        throw new LedgerConflictError(`Failed to commit rollback attempt "${params.attemptId}"`);
      }

      // Retain active_attempt_id while workspace restores under lease!
      const projUpd = this.db
        .prepare(
          `UPDATE projects
           SET preview_rev = ?, cas_version = ?, pending_sync_source_rev = ?, updated_at = ?
           WHERE project_id = ? AND active_attempt_id = ? AND worker_epoch = ? AND cas_version = ?`,
        )
        .run(
          params.targetRevision,
          nextCasVersion,
          target.sourceRev,
          now,
          params.projectId,
          params.attemptId,
          params.expectedWorkerEpoch,
          params.expectedCasVersion,
        );
      if (projUpd.changes !== 1) {
        throw new LedgerConflictError(`Failed to flip preview_rev on rollback`);
      }

      if (this.getVisibleChatHead(params.projectId, LIVE_CHAT_REVISION)) {
        const target = this.ensureVisibleChatCheckpoint(params.projectId, params.targetRevision);
        this.setVisibleChatHead(params.projectId, LIVE_CHAT_REVISION, target);
      }

      return {
        pointers: {
          ...proj.pointers,
          previewRev: params.targetRevision,
          casVersion: nextCasVersion,
          updatedAt: now,
        },
        target,
        snapshot,
      };
    });
  }

  assertRevisionPublishable(
    projectId: string,
    revision: number,
    options?: { allowPreviewPublish?: boolean },
  ): RevisionRecord {
    const rev = this.getRevision(projectId, revision);
    if (!rev) throw new Error(`Revision v${revision} not found`);

    const evRow = this.db
      .prepare(
        `SELECT project_id, artifact_digest_hex, verification_level, promotable, evidence_json
         FROM playtest_evidence WHERE evidence_id = ?`,
      )
      .get(rev.evidenceId) as
      | {
          project_id: string;
          artifact_digest_hex: string;
          verification_level: string;
          promotable: number;
          evidence_json: string;
        }
      | undefined;
    if (!evRow) {
      throw new PromotionGateError(`Cannot publish v${revision}: missing evidence ${rev.evidenceId}`);
    }
    if (evRow.project_id !== projectId) {
      throw new PromotionGateError(
        `Cannot publish v${revision}: evidence ${rev.evidenceId} belongs to another project`,
      );
    }
    if (
      evRow.artifact_digest_hex !== rev.artifactDigestHex ||
      evRow.promotable !== 1 ||
      evRow.verification_level === "failed"
    ) {
      throw new PromotionGateError(
        `Cannot publish v${revision}: evidence digest/promotable/verification mismatch (${evRow.verification_level})`,
      );
    }
    const ev = PlaytestEvidenceSchema.parse(JSON.parse(evRow.evidence_json));
    if (
      !ev.promotable ||
      ev.artifactDigestHex !== rev.artifactDigestHex ||
      ev.verificationLevel === "failed"
    ) {
      throw new PromotionGateError(
        `Cannot publish v${revision}: parsed evidence is not promotable for ${rev.artifactDigestHex}`,
      );
    }
    if (
      !options?.allowPreviewPublish &&
      (evRow.verification_level !== "gameplay_verified" ||
        ev.verificationLevel !== "gameplay_verified" ||
        rev.needsFullShipCheck === true ||
        this.getFastTrackDriftStatus(projectId, revision).lastFullRevision !== revision)
    ) {
      throw new PromotionGateError(
        `Cannot publish v${revision}: requires full gameplay_verified ship verification (got ${ev.verificationLevel}); run full ship check first`,
      );
    }
    return rev;
  }

  publishVerifiedRevision(
    projectId: string,
    revision: number,
    options?: { allowPreviewPublish?: boolean },
  ): ProjectPointers {
    return this.runTransaction(() => {
      const proj = this.getProject(projectId);
      if (!proj) throw new Error(`Project not found: ${projectId}`);
      const rev = this.assertRevisionPublishable(projectId, revision, options);

      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE projects SET published_rev = ?, published_digest_label = ?, updated_at = ? WHERE project_id = ?`,
        )
        .run(revision, rev.artifactDigestLabel, now, projectId);

      return {
        ...proj.pointers,
        publishedRev: revision,
        publishedDigestLabel: rev.artifactDigestLabel,
        updatedAt: now,
      };
    });
  }

  getRevision(projectId: string, revision: number): RevisionRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM revisions WHERE project_id = ? AND revision = ?`)
      .get(projectId, revision) as Record<string, unknown> | undefined;
    return row ? mapRevisionRow(row) : null;
  }

  listRevisions(projectId: string): RevisionRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM revisions WHERE project_id = ? ORDER BY revision DESC`)
      .all(projectId) as Record<string, unknown>[];
    return rows.map(mapRevisionRow);
  }

  getNextRevision(projectId: string): number {
    const row = this.db
      .prepare(`SELECT COALESCE(MAX(revision), 0) AS max_rev FROM revisions WHERE project_id = ?`)
      .get(projectId) as { max_rev: number };
    return Number(row.max_rev) + 1;
  }

  getSessionSnapshot(projectId: string, revision: number): SessionSnapshot | null {
    const row = this.db
      .prepare(`SELECT snapshot_json FROM session_snapshots WHERE project_id = ? AND revision = ?`)
      .get(projectId, revision) as { snapshot_json: string } | undefined;
    if (!row) return null;
    return sanitizeSessionSnapshotVisibleText(
      alignSnapshotRevision(SessionSnapshotSchema.parse(JSON.parse(row.snapshot_json)), revision),
      "storage",
    );
  }

  getVisibleChat(projectId: string, revision = LIVE_CHAT_REVISION): ChatHistoryItem[] | null {
    const head = this.getVisibleChatHead(projectId, revision);
    if (!head) return null;
    const items: ChatHistoryItem[] = [];
    const read = this.db.prepare("SELECT previous_entry_id, items_json FROM visible_chat_entries WHERE entry_id = ?");
    let entryId = head.entry_id;
    while (entryId !== null && items.length < 80) {
      const row = read.get(entryId) as { previous_entry_id: number | null; items_json: string } | undefined;
      if (!row) break;
      items.unshift(...JSON.parse(row.items_json) as ChatHistoryItem[]);
      entryId = row.previous_entry_id;
    }
    return sanitizeVisibleChatItems(items.slice(-80), "storage");
  }

  appendVisibleChat(
    projectId: string,
    revision: number,
    expectedCasVersion: number,
    items: readonly ChatHistoryItem[],
  ): void {
    this.runTransaction(() => {
      this.assertVisibleChatBaseline(projectId, revision, expectedCasVersion);
      this.writeVisibleChat(projectId, revision, items);
    });
  }

  private assertVisibleChatBaseline(projectId: string, revision: number, expectedCasVersion: number): void {
    const sync = this.getProjectSyncState(projectId);
    if (!sync || (sync.previewRev ?? 0) !== revision || sync.casVersion !== expectedCasVersion || sync.activeAttemptId) {
      throw new LedgerConflictError("Project changed while updating the conversation");
    }
  }

  private writeVisibleChat(projectId: string, revision: number, items: readonly ChatHistoryItem[], reset = false): void {
    const live = this.getVisibleChatHead(projectId, LIVE_CHAT_REVISION);
    const previous = live ? live.entry_id : this.ensureVisibleChatCheckpoint(projectId, revision);
    const next = this.insertVisibleChatEntries(reset ? null : previous, items);
    this.setVisibleChatHead(projectId, LIVE_CHAT_REVISION, next);
  }

  private ensureVisibleChatCheckpoint(projectId: string, revision: number): number | null {
    const saved = this.getVisibleChatHead(projectId, revision);
    if (saved) return saved.entry_id;
    const snapshot = revision === 0 ? this.getProjectSyncState(projectId)?.baselineSessionSnapshot :
      this.getSessionSnapshot(projectId, revision);
    const entryId = this.insertVisibleChatEntries(null, extractChatHistoryFromSnapshot(snapshot));
    this.setVisibleChatHead(projectId, revision, entryId);
    return entryId;
  }

  private getVisibleChatHead(projectId: string, revision: number): { entry_id: number | null } | undefined {
    return this.db.prepare("SELECT entry_id FROM visible_chat_heads WHERE project_id = ? AND revision = ?")
      .get(projectId, revision) as { entry_id: number | null } | undefined;
  }

  private setVisibleChatHead(projectId: string, revision: number, entryId: number | null): void {
    this.db.prepare(`
      INSERT INTO visible_chat_heads(project_id, revision, entry_id) VALUES (?, ?, ?)
      ON CONFLICT(project_id, revision) DO UPDATE SET entry_id = excluded.entry_id
    `).run(projectId, revision, entryId);
  }

  private insertVisibleChatEntries(previous: number | null, items: readonly ChatHistoryItem[]): number | null {
    if (!items.length) return previous;
    const sanitized = sanitizeVisibleChatItems(items, "storage");
    const row = this.db.prepare("INSERT INTO visible_chat_entries(previous_entry_id, items_json) VALUES (?, ?)")
      .run(previous, JSON.stringify(sanitized));
    return Number(row.lastInsertRowid);
  }

  updateSessionSnapshot(
    projectId: string,
    revision: number,
    snapshot: SessionSnapshot,
    visibleChat?: { expectedCasVersion: number; items: readonly ChatHistoryItem[]; reset?: boolean },
  ): void {
    if (!Number.isInteger(revision) || revision < 0) {
      throw new Error(`Invalid revision for updateSessionSnapshot: ${revision}`);
    }
    const parsed = sanitizeSessionSnapshotVisibleText(SessionSnapshotSchema.parse(snapshot), "storage");
    this.runTransaction(() => {
      if (visibleChat) {
        this.assertVisibleChatBaseline(projectId, revision, visibleChat.expectedCasVersion);
        this.writeVisibleChat(projectId, revision, visibleChat.items, visibleChat.reset);
      }
      if (revision === 0) {
        const proj = this.db
          .prepare(`SELECT project_id FROM projects WHERE project_id = ?`)
          .get(projectId) as { project_id: string } | undefined;
        if (!proj) return;
        this.db
          .prepare(
            `UPDATE projects
             SET baseline_session_json = ?, updated_at = ?
             WHERE project_id = ?`,
          )
          .run(JSON.stringify(parsed), new Date().toISOString(), projectId);
        return;
      }
      const aligned = alignSnapshotRevision(parsed, revision);
      this.db
        .prepare(
          `INSERT INTO session_snapshots (
            project_id, revision, adapter_kind, provider, model_id,
            active_leaf_id, snapshot_json, saved_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(project_id, revision) DO UPDATE SET
            adapter_kind = excluded.adapter_kind,
            provider = excluded.provider,
            model_id = excluded.model_id,
            active_leaf_id = excluded.active_leaf_id,
            snapshot_json = excluded.snapshot_json,
            saved_at = excluded.saved_at`,
        )
        .run(
          projectId,
          revision,
          aligned.adapterKind,
          aligned.provider,
          aligned.modelId,
          aligned.activeLeafId,
          JSON.stringify(aligned),
          aligned.savedAt,
        );
    });
  }

  getEvidence(evidenceId: string): PlaytestEvidence | null {
    const row = this.db
      .prepare(`SELECT evidence_json FROM playtest_evidence WHERE evidence_id = ?`)
      .get(evidenceId) as { evidence_json: string } | undefined;
    return row ? PlaytestEvidenceSchema.parse(JSON.parse(row.evidence_json)) : null;
  }

  recordCost(entry: CostLedgerEntry): void {
    this.runTransaction(() => {
      const attemptRow = this.db
        .prepare(`SELECT project_id FROM attempts WHERE attempt_id = ?`)
        .get(entry.attemptId) as { project_id: string } | undefined;
      if (!attemptRow || attemptRow.project_id !== entry.projectId) {
        throw new Error(
          `Attempt "${entry.attemptId}" does not belong to project "${entry.projectId}"`,
        );
      }
      this.db
        .prepare(
          `INSERT INTO cost_ledger (
            entry_id, project_id, attempt_id, category, provider, model,
            input_tokens, output_tokens, cost_usd, succeeded, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          entry.entryId,
          entry.projectId,
          entry.attemptId,
          entry.category,
          entry.provider,
          entry.model,
          entry.inputTokens,
          entry.outputTokens,
          entry.costUsd,
          entry.succeeded ? 1 : 0,
          entry.createdAt,
        );
    });
  }

  getAssetGenerationOp(
    projectId: string,
    providerAccountId: string,
    idempotencyKey: string,
  ): {
    projectId: string;
    providerAccountId: string;
    idempotencyKey: string;
    logicalFingerprint: string;
    slotId: string;
    referenceDigest: string | null;
    generationInput: AssetGenerationInput | null;
    candidateId: string | null;
    provider: string | null;
    model: string | null;
    costUsd: number;
    costRecorded: boolean;
    completedResultJson: string | null;
    createdAt: string;
    updatedAt: string;
  } | null {
    const row = this.db
      .prepare(
        `SELECT * FROM asset_generation_ops
         WHERE project_id = ? AND provider_account_id = ? AND idempotency_key = ?`,
      )
      .get(projectId, providerAccountId, idempotencyKey) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      projectId: String(row.project_id),
      providerAccountId: String(row.provider_account_id),
      idempotencyKey: String(row.idempotency_key),
      logicalFingerprint: String(row.logical_fingerprint),
      slotId: String(row.slot_id),
      referenceDigest: row.reference_digest === null ? null : String(row.reference_digest),
      generationInput: row.generation_input_json === null
        ? null
        : JSON.parse(String(row.generation_input_json)) as AssetGenerationInput,
      candidateId: row.candidate_id === null ? null : String(row.candidate_id),
      provider: row.provider === null ? null : String(row.provider),
      model: row.model === null ? null : String(row.model),
      costUsd: Number(row.cost_usd ?? 0),
      costRecorded: Number(row.cost_recorded ?? 0) === 1,
      completedResultJson:
        row.completed_result_json === null ? null : String(row.completed_result_json),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  upsertAssetGenerationOp(params: {
    projectId: string;
    providerAccountId: string;
    idempotencyKey: string;
    logicalFingerprint: string;
    slotId: string;
    referenceDigest?: string | null;
    generationInput?: AssetGenerationInput;
    candidateId?: string | null;
    provider?: string | null;
    model?: string | null;
    costUsd?: number;
    costRecorded?: boolean;
    completedResultJson?: string | null;
  }): void {
    const now = new Date().toISOString();
    this.runTransaction(() => {
      const existing = this.getAssetGenerationOp(params.projectId, params.providerAccountId, params.idempotencyKey);
      const inputJson = params.generationInput ? JSON.stringify(params.generationInput) : null;
      if (existing) {
        if (existing.logicalFingerprint !== params.logicalFingerprint) {
          throw new CommandPayloadMismatchError(
            `Asset generation idempotencyKey "${params.idempotencyKey}" already registered with different payload fingerprint`,
          );
        }
        this.db
          .prepare(
            `UPDATE asset_generation_ops
             SET reference_digest = ?,
                 generation_input_json = COALESCE(generation_input_json, ?),
                 candidate_id = COALESCE(?, candidate_id),
                 provider = COALESCE(?, provider),
                 model = COALESCE(?, model),
                 cost_usd = COALESCE(?, cost_usd),
                 cost_recorded = CASE WHEN ? = 1 THEN 1 ELSE cost_recorded END,
                 completed_result_json = COALESCE(?, completed_result_json),
                 updated_at = ?
             WHERE project_id = ? AND provider_account_id = ? AND idempotency_key = ?`,
          )
          .run(
            existing.generationInput || !params.generationInput ? existing.referenceDigest : params.referenceDigest ?? null,
            inputJson,
            params.candidateId ?? null,
            params.provider ?? null,
            params.model ?? null,
            params.costUsd ?? null,
            params.costRecorded ? 1 : 0,
            params.completedResultJson ?? null,
            now,
            params.projectId,
            params.providerAccountId,
            params.idempotencyKey,
          );
      } else {
        this.db
          .prepare(
            `INSERT INTO asset_generation_ops (
               project_id, provider_account_id, idempotency_key, logical_fingerprint,
               slot_id, reference_digest, generation_input_json, candidate_id, provider, model, cost_usd,
               cost_recorded, completed_result_json, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            params.projectId,
            params.providerAccountId,
            params.idempotencyKey,
            params.logicalFingerprint,
            params.slotId,
            params.referenceDigest ?? null,
            inputJson,
            params.candidateId ?? null,
            params.provider ?? null,
            params.model ?? null,
            params.costUsd ?? 0,
            params.costRecorded ? 1 : 0,
            params.completedResultJson ?? null,
            now,
            now,
          );
      }
    });
  }

  /**
   * Atomically records image cost (exactly once) and persists the completed idempotent
   * asset operation receipt inside a single SQLite transaction so crash/write failures can
   * NEVER leave cost recorded without marking `cost_recorded = 1` + `completed_result_json`.
   */
  recordAssetOpCompletion(params: {
    projectId: string;
    providerAccountId: string;
    idempotencyKey: string;
    logicalFingerprint: string;
    slotId: string;
    candidateId: string;
    provider: string;
    model: string;
    costUsd: number;
    costEntry: CostLedgerEntry;
    completedResultJson?: string | null;
  }): void {
    const now = new Date().toISOString();
    this.runTransaction(() => {
      const existing = this.db
        .prepare(
          `SELECT logical_fingerprint, cost_recorded FROM asset_generation_ops
           WHERE project_id = ? AND provider_account_id = ? AND idempotency_key = ?`,
        )
        .get(params.projectId, params.providerAccountId, params.idempotencyKey) as
        | { logical_fingerprint: string; cost_recorded: number }
        | undefined;
      if (existing && existing.logical_fingerprint !== params.logicalFingerprint) {
        throw new CommandPayloadMismatchError(
          `Asset generation idempotencyKey "${params.idempotencyKey}" already registered with different payload fingerprint`,
        );
      }

      const alreadyBilledForAttempt = this.db
        .prepare(
          `SELECT 1 FROM cost_ledger WHERE project_id = ? AND attempt_id = ? AND category = 'image' LIMIT 1`,
        )
        .get(params.costEntry.projectId, params.costEntry.attemptId);
      if ((!existing || existing.cost_recorded !== 1) && !alreadyBilledForAttempt) {
        const attemptRow = this.db
          .prepare(`SELECT project_id FROM attempts WHERE attempt_id = ?`)
          .get(params.costEntry.attemptId) as { project_id: string } | undefined;
        if (!attemptRow || attemptRow.project_id !== params.costEntry.projectId) {
          throw new Error(
            `Attempt "${params.costEntry.attemptId}" does not belong to project "${params.costEntry.projectId}"`,
          );
        }
        this.db
          .prepare(
            `INSERT INTO cost_ledger (
              entry_id, project_id, attempt_id, category, provider, model,
              input_tokens, output_tokens, cost_usd, succeeded, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            params.costEntry.entryId,
            params.costEntry.projectId,
            params.costEntry.attemptId,
            params.costEntry.category,
            params.costEntry.provider,
            params.costEntry.model,
            params.costEntry.inputTokens,
            params.costEntry.outputTokens,
            params.costEntry.costUsd,
            params.costEntry.succeeded ? 1 : 0,
            params.costEntry.createdAt,
          );
      }

      if (existing) {
        this.db
          .prepare(
            `UPDATE asset_generation_ops
             SET candidate_id = COALESCE(?, candidate_id),
                 provider = COALESCE(?, provider),
                 model = COALESCE(?, model),
                 cost_usd = ?,
                 cost_recorded = 1,
                 completed_result_json = COALESCE(?, completed_result_json),
                 updated_at = ?
             WHERE project_id = ? AND provider_account_id = ? AND idempotency_key = ?`,
          )
          .run(
            params.candidateId,
            params.provider,
            params.model,
            params.costUsd,
            params.completedResultJson ?? null,
            now,
            params.projectId,
            params.providerAccountId,
            params.idempotencyKey,
          );
      } else {
        this.db
          .prepare(
            `INSERT INTO asset_generation_ops (
               project_id, provider_account_id, idempotency_key, logical_fingerprint,
               slot_id, reference_digest, candidate_id, provider, model, cost_usd,
               cost_recorded, completed_result_json, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 1, ?, ?, ?)`,
          )
          .run(
            params.projectId,
            params.providerAccountId,
            params.idempotencyKey,
            params.logicalFingerprint,
            params.slotId,
            params.candidateId,
            params.provider,
            params.model,
            params.costUsd,
            params.completedResultJson ?? null,
            now,
            now,
          );
      }
    });
  }

  getProjectTotalCost(projectId: string): {
    totalUsd: number;
    succeededUsd: number;
    failedAndRetryUsd: number;
    entryCount: number;
  } {
    const row = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(cost_usd), 0) AS total_usd,
           COALESCE(SUM(CASE WHEN succeeded = 1 THEN cost_usd ELSE 0 END), 0) AS ok_usd,
           COALESCE(SUM(CASE WHEN succeeded = 0 THEN cost_usd ELSE 0 END), 0) AS fail_usd,
           COUNT(*) AS cnt
         FROM (
           SELECT cost_usd, succeeded FROM cost_ledger WHERE project_id = ?
           UNION ALL
           SELECT cost_usd, 1 FROM asset_generation_ops WHERE project_id = ?
             AND cost_recorded = 0 AND candidate_id IS NOT NULL
             AND json_extract(generation_input_json, '$.previewOnly') = 1
         )`,
      )
      .get(projectId, projectId) as { total_usd: number; ok_usd: number; fail_usd: number; cnt: number };
    return {
      totalUsd: Number(row.total_usd),
      succeededUsd: Number(row.ok_usd),
      failedAndRetryUsd: Number(row.fail_usd),
      entryCount: Number(row.cnt),
    };
  }

  getProjectCostSummary(projectId: string): {
    totalUsd: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    llmTurns: number;
    imageGenerations: number;
  } {
    const row = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(cost_usd), 0) AS total_usd,
           COALESCE(SUM(input_tokens), 0) AS input_tokens,
           COALESCE(SUM(output_tokens), 0) AS output_tokens,
           COALESCE(SUM(CASE WHEN category = 'llm' THEN 1 ELSE 0 END), 0) AS llm_turns,
           COALESCE(SUM(CASE WHEN category = 'image' THEN 1 ELSE 0 END), 0) AS image_gens
         FROM (
           SELECT cost_usd, input_tokens, output_tokens, category FROM cost_ledger WHERE project_id = ?
           UNION ALL
           SELECT cost_usd, 0, 0, 'image' FROM asset_generation_ops WHERE project_id = ?
             AND cost_recorded = 0 AND candidate_id IS NOT NULL
             AND json_extract(generation_input_json, '$.previewOnly') = 1
         )`,
      )
      .get(projectId, projectId) as {
      total_usd: number;
      input_tokens: number;
      output_tokens: number;
      llm_turns: number;
      image_gens: number;
    };
    return {
      totalUsd: Number(row.total_usd),
      totalInputTokens: Number(row.input_tokens),
      totalOutputTokens: Number(row.output_tokens),
      llmTurns: Number(row.llm_turns),
      imageGenerations: Number(row.image_gens),
    };
  }

  listProjectCosts(projectId: string, limit = 30): CostLedgerEntry[] {
    const rows = this.db
      .prepare(
        `SELECT entry_id, project_id, attempt_id, category, provider, model,
                input_tokens, output_tokens, cost_usd, succeeded, created_at
         FROM cost_ledger
         WHERE project_id = ?
         ORDER BY rowid DESC
         LIMIT ?`,
      )
      .all(projectId, limit) as Array<{
      entry_id: string;
      project_id: string;
      attempt_id: string;
      category: CostLedgerEntry["category"];
      provider: string;
      model: string;
      input_tokens: number;
      output_tokens: number;
      cost_usd: number;
      succeeded: number;
      created_at: string;
    }>;
    return rows.map((r) => ({
      entryId: r.entry_id,
      projectId: r.project_id,
      attemptId: r.attempt_id,
      category: r.category,
      provider: r.provider,
      model: r.model,
      inputTokens: Number(r.input_tokens),
      outputTokens: Number(r.output_tokens),
      costUsd: Number(r.cost_usd),
      succeeded: r.succeeded === 1,
      createdAt: r.created_at,
    }));
  }

  getAssetCandidateByKey(
    projectId: string,
    providerAccountId: string,
    idempotencyKey: string,
  ): AssetCandidate | null {
    const row = this.db
      .prepare(
        `SELECT * FROM asset_candidates
         WHERE project_id = ? AND provider_account_id = ? AND idempotency_key = ?`,
      )
      .get(projectId, providerAccountId, idempotencyKey) as Record<string, unknown> | undefined;
    return row ? mapCandidateRow(row) : null;
  }

  claimAssetCandidateSubmission(params: {
    projectId: string;
    slotId: string;
    providerAccountId: string;
    idempotencyKey: string;
    requestFingerprint: string;
    provider: string;
    model: string;
    allowResubmit: boolean;
    recoverOnly?: boolean;
  }): AssetCandidateClaimResult {
    return this.runTransaction(() => {
      const existing = this.getAssetCandidateByKey(
        params.projectId,
        params.providerAccountId,
        params.idempotencyKey,
      );
      const now = new Date().toISOString();

      if (!existing) {
        if (params.recoverOnly) throw new LedgerConflictError(`Missing candidate to recover: ${params.idempotencyKey}`);
        const created: AssetCandidate = AssetCandidateSchema.parse({
          candidateId: randomUUID(),
          projectId: params.projectId,
          slotId: params.slotId,
          providerAccountId: params.providerAccountId,
          idempotencyKey: params.idempotencyKey,
          requestFingerprint: params.requestFingerprint,
          status: "pending",
          remoteStatus: "pending",
          localState: "none",
          version: 1,
          provider: params.provider,
          model: params.model,
          createdAt: now,
          updatedAt: now,
        });
        this.db
          .prepare(
            `INSERT INTO asset_candidates (
              candidate_id, project_id, slot_id, provider_account_id, idempotency_key,
              request_fingerprint, status, remote_status, local_state, version,
              content_hash, local_path, width, height, cost_usd,
              provider, model, provider_job_id, error_message, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, NULL, NULL, ?, ?)`,
          )
          .run(
            created.candidateId,
            created.projectId,
            created.slotId,
            created.providerAccountId,
            created.idempotencyKey,
            created.requestFingerprint,
            created.status,
            created.remoteStatus,
            created.localState,
            created.version,
            created.provider,
            created.model,
            created.createdAt,
            created.updatedAt,
          );
        return { action: "submit", candidate: created };
      }

      if (existing.requestFingerprint !== params.requestFingerprint) {
        throw new CommandPayloadMismatchError(params.idempotencyKey);
      }

      if (existing.status === "ready") {
        return { action: "reuse_ready", candidate: existing };
      }

      if (existing.remoteStatus === "completed") {
        if (existing.localState === "fetching") {
          // Check OS-level PID liveness of fetch lease owner: if owner process died (e.g. SIGKILL mid-write),
          // atomically reclaim the fetch lease so recovery can call `fetchJobArtifact` without re-billing!
          const ownerRow = this.db
            .prepare(`SELECT fetch_owner_pid FROM asset_candidates WHERE candidate_id = ?`)
            .get(existing.candidateId) as { fetch_owner_pid: number | null } | undefined;
          const ownerPid =
            ownerRow && ownerRow.fetch_owner_pid !== null ? Number(ownerRow.fetch_owner_pid) : null;
          if (ownerPid !== null && isProcessAlive(ownerPid)) {
            return { action: "in_progress", candidate: existing };
          }
          const nextVersion = existing.version + 1;
          const reclaimed = this.db
            .prepare(
              `UPDATE asset_candidates
               SET local_state = 'fetching', fetch_owner_pid = ?, version = ?, updated_at = ?
               WHERE candidate_id = ? AND version = ? AND local_state = 'fetching'`,
            )
            .run(process.pid, nextVersion, now, existing.candidateId, existing.version);
          if (reclaimed.changes !== 1) {
            const latest = this.getAssetCandidate(existing.candidateId) ?? existing;
            return { action: "in_progress", candidate: latest };
          }
          return {
            action: "fetch_remote",
            candidate: {
              ...existing,
              localState: "fetching",
              version: nextVersion,
              updatedAt: now,
            },
          };
        }
        if (existing.localState !== "persisted") {
          const nextVersion = existing.version + 1;
          const res = this.db
            .prepare(
              `UPDATE asset_candidates
               SET local_state = 'fetching', fetch_owner_pid = ?, version = ?, updated_at = ?
               WHERE candidate_id = ? AND version = ? AND local_state IN ('none','write_failed')`,
            )
            .run(process.pid, nextVersion, now, existing.candidateId, existing.version);
          if (res.changes !== 1) {
            const latest = this.getAssetCandidate(existing.candidateId) ?? existing;
            return { action: "in_progress", candidate: latest };
          }
          return {
            action: "fetch_remote",
            candidate: {
              ...existing,
              localState: "fetching",
              version: nextVersion,
              updatedAt: now,
            },
          };
        }
      }

      if (existing.remoteStatus === "pending" || existing.remoteStatus === "unknown_outcome") {
        return { action: "poll_remote", candidate: existing };
      }

      if (existing.remoteStatus === "failed" && !params.allowResubmit) {
        return { action: "poll_remote", candidate: existing };
      }
      if (params.recoverOnly) return { action: "in_progress", candidate: existing };

      const nextVersion = existing.version + 1;
      const res = this.db
        .prepare(
          `UPDATE asset_candidates
           SET status = 'pending', remote_status = 'pending', error_message = NULL,
               version = ?, updated_at = ?
           WHERE candidate_id = ? AND version = ?`,
        )
        .run(nextVersion, now, existing.candidateId, existing.version);
      if (res.changes !== 1) {
        const latest = this.getAssetCandidate(existing.candidateId) ?? existing;
        return { action: "in_progress", candidate: latest };
      }
      return {
        action: "submit",
        candidate: {
          ...existing,
          status: "pending",
          remoteStatus: "pending",
          version: nextVersion,
          updatedAt: now,
        },
      };
    });
  }

  updateAssetCandidateVersioned(
    candidateId: string,
    expectedVersion: number,
    patch: {
      status?: AssetCandidate["status"];
      remoteStatus?: AssetCandidate["remoteStatus"];
      localState?: AssetCandidate["localState"];
      contentHash?: string;
      localPath?: string;
      width?: number;
      height?: number;
      costUsd?: number;
      provider?: string;
      model?: string;
      providerJobId?: string;
      errorMessage?: string;
      updatedAt: string;
    },
  ): AssetCandidate {
    return this.runTransaction(() => {
      const existing = this.getAssetCandidate(candidateId);
      if (!existing) {
        throw new Error(`Asset candidate not found: ${candidateId}`);
      }
      if (existing.version !== expectedVersion) {
        throw new LedgerConflictError(
          `Asset candidate "${candidateId}" version conflict: expected ${expectedVersion}, actual ${existing.version}`,
        );
      }

      const next: AssetCandidate = AssetCandidateSchema.parse({
        ...existing,
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.remoteStatus !== undefined ? { remoteStatus: patch.remoteStatus } : {}),
        ...(patch.localState !== undefined ? { localState: patch.localState } : {}),
        ...(patch.contentHash !== undefined ? { contentHash: patch.contentHash } : {}),
        ...(patch.localPath !== undefined ? { localPath: patch.localPath } : {}),
        ...(patch.width !== undefined ? { width: patch.width } : {}),
        ...(patch.height !== undefined ? { height: patch.height } : {}),
        ...(patch.costUsd !== undefined ? { costUsd: patch.costUsd } : {}),
        ...(patch.provider !== undefined && patch.provider.trim() ? { provider: patch.provider } : {}),
        ...(patch.model !== undefined && patch.model.trim() ? { model: patch.model } : {}),
        ...(patch.providerJobId !== undefined ? { providerJobId: patch.providerJobId } : {}),
        ...(patch.errorMessage !== undefined ? { errorMessage: patch.errorMessage } : {}),
        version: expectedVersion + 1,
        updatedAt: patch.updatedAt,
      });

      const nextFetchOwnerPid = next.localState === "fetching" ? process.pid : null;
      const res = this.db
        .prepare(
          `UPDATE asset_candidates
           SET status = ?, remote_status = ?, local_state = ?, fetch_owner_pid = ?, version = ?,
               content_hash = ?, local_path = ?, width = ?, height = ?,
               cost_usd = ?, provider = ?, model = ?, provider_job_id = ?, error_message = ?, updated_at = ?
           WHERE candidate_id = ? AND version = ?`,
        )
        .run(
          next.status,
          next.remoteStatus,
          next.localState,
          nextFetchOwnerPid,
          next.version,
          next.contentHash ?? null,
          next.localPath ?? null,
          next.width ?? null,
          next.height ?? null,
          next.costUsd ?? null,
          next.provider,
          next.model,
          next.providerJobId ?? null,
          next.errorMessage ?? null,
          next.updatedAt,
          candidateId,
          expectedVersion,
        );
      if (res.changes !== 1) {
        throw new LedgerConflictError(`Concurrent version conflict updating asset candidate ${candidateId}`);
      }
      return next;
    });
  }

  getAssetCandidate(candidateId: string): AssetCandidate | null {
    const row = this.db
      .prepare(`SELECT * FROM asset_candidates WHERE candidate_id = ?`)
      .get(candidateId) as Record<string, unknown> | undefined;
    return row ? mapCandidateRow(row) : null;
  }

  recordPrepareOriginalLink(link: ProjectPrepareOriginalTelemetryLink): boolean {
    return this.writePrepareOriginalTelemetry(() => {
      const safeTimings: Record<string, number> = {};
      for (const [key, val] of Object.entries(link.stageTimings)) {
        if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
          safeTimings[key] = Math.round(val * 100) / 100;
        }
      }
      const res = this.db
        .prepare(
          `INSERT OR IGNORE INTO prepare_original_telemetry (
            preparation_id, project_id, request_id, operation_id, first_attempt_id,
            provider_kind, provider, model_id, status, error_category,
            total_duration_ms, stage_timings_json, started_at_utc, finished_at_utc, linked_at_utc
          ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
            WHERE NOT EXISTS (SELECT 1 FROM prepare_original_telemetry WHERE project_id = ?)`,
        )
        .run(
          link.preparationId,
          link.projectId,
          link.requestId,
          link.operationId,
          link.firstAttemptId ?? null,
          link.providerKind ?? null,
          link.provider ?? null,
          link.modelId ?? null,
          link.status,
          link.errorCategory ?? null,
          Math.max(0, Math.round(link.totalDurationMs * 100) / 100),
          JSON.stringify(safeTimings),
          link.startedAtUtc,
          link.finishedAtUtc ?? null,
          link.linkedAtUtc,
          link.projectId,
        );
      return res.changes === 1;
    });
  }

  attachFirstAttemptToPrepareOriginal(projectId: string, attemptId: string): boolean {
    if (!attemptId.trim()) return false;
    return this.writePrepareOriginalTelemetry(() => {
      const latest = this.db
        .prepare(
          `SELECT preparation_id, first_attempt_id
           FROM prepare_original_telemetry
           WHERE project_id = ?
           ORDER BY linked_at_utc DESC, rowid DESC
           LIMIT 1`,
        )
        .get(projectId) as { preparation_id: string; first_attempt_id: string | null } | undefined;
      if (!latest || latest.first_attempt_id !== null) return false;
      const res = this.db
        .prepare(
          `UPDATE prepare_original_telemetry
           SET first_attempt_id = ?
           WHERE preparation_id = ? AND project_id = ? AND first_attempt_id IS NULL`,
        )
        .run(attemptId, latest.preparation_id, projectId);
      return res.changes === 1;
    });
  }

  private writePrepareOriginalTelemetry(write: () => boolean): boolean {
    this.db.exec("PRAGMA busy_timeout = 0");
    try {
      return write();
    } finally {
      this.db.exec("PRAGMA busy_timeout = 5000");
    }
  }

  listPrepareOriginalLinks(projectId: string): ProjectPrepareOriginalTelemetryLink[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM prepare_original_telemetry
         WHERE project_id = ?
         ORDER BY linked_at_utc DESC, rowid DESC`,
      )
      .all(projectId) as Record<string, unknown>[];
    return rows.map((row) => {
      let stageTimings: Record<string, number> = {};
      try {
        const parsed = JSON.parse(String(row.stage_timings_json)) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed)) {
            if (typeof v === "number" && Number.isFinite(v) && v >= 0) stageTimings[k] = v;
          }
        }
      } catch {
        stageTimings = {};
      }
      return {
        preparationId: String(row.preparation_id),
        projectId: String(row.project_id),
        requestId: String(row.request_id),
        operationId: String(row.operation_id),
        ...(typeof row.first_attempt_id === "string" && row.first_attempt_id
          ? { firstAttemptId: row.first_attempt_id }
          : {}),
        ...(typeof row.provider_kind === "string" && row.provider_kind
          ? { providerKind: row.provider_kind }
          : {}),
        ...(typeof row.provider === "string" && row.provider ? { provider: row.provider } : {}),
        ...(typeof row.model_id === "string" && row.model_id ? { modelId: row.model_id } : {}),
        status: String(row.status),
        ...(typeof row.error_category === "string" && row.error_category
          ? { errorCategory: row.error_category }
          : {}),
        totalDurationMs: Number(row.total_duration_ms),
        stageTimings,
        startedAtUtc: String(row.started_at_utc),
        ...(typeof row.finished_at_utc === "string" && row.finished_at_utc
          ? { finishedAtUtc: row.finished_at_utc }
          : {}),
        linkedAtUtc: String(row.linked_at_utc),
      };
    });
  }

  private insertEvidenceImmutable(
    projectId: string,
    attemptId: string,
    evidence: PlaytestEvidence,
  ): void {
    const serialized = canonicalJson(stripUndefinedForJson(evidence));
    const existing = this.db
      .prepare(
        `SELECT project_id, attempt_id, artifact_digest_hex, evidence_json
         FROM playtest_evidence WHERE evidence_id = ?`,
      )
      .get(evidence.evidenceId) as
      | { project_id: string; attempt_id: string; artifact_digest_hex: string; evidence_json: string }
      | undefined;

    if (existing) {
      const existingCanon = canonicalJson(stripUndefinedForJson(JSON.parse(existing.evidence_json)));
      if (
        existing.project_id === projectId &&
        existing.attempt_id === attemptId &&
        existing.artifact_digest_hex === evidence.artifactDigestHex &&
        existingCanon === serialized
      ) {
        return;
      }
      throw new PromotionGateError(
        `Evidence ID "${evidence.evidenceId}" already exists with conflicting payload or ownership`,
      );
    }

    this.db
      .prepare(
        `INSERT INTO playtest_evidence (
          evidence_id, project_id, attempt_id, artifact_digest_hex,
          verification_level, promotable, evidence_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        evidence.evidenceId,
        projectId,
        attemptId,
        evidence.artifactDigestHex,
        evidence.verificationLevel,
        evidence.promotable ? 1 : 0,
        serialized,
        evidence.createdAt,
      );
  }
}

function mapAttemptRow(row: Record<string, unknown>): AttemptRecord {
  return {
    attemptId: String(row.attempt_id),
    commandId: String(row.command_id),
    requestFingerprint: String(row.request_fingerprint),
    projectId: String(row.project_id),
    baseRevision: Number(row.base_revision),
    baseCasVersion: Number(row.base_cas_version),
    workerEpoch: Number(row.worker_epoch),
    kind: String(row.kind) as AttemptRecord["kind"],
    status: String(row.status) as TurnStatus,
    ...(typeof row.prompt === "string" && row.prompt.length > 0 ? { prompt: row.prompt } : {}),
    ...(row.candidate_digest_hex !== null ? { candidateDigestHex: String(row.candidate_digest_hex) } : {}),
    ...(row.evidence_id !== null ? { evidenceId: String(row.evidence_id) } : {}),
    ...(row.error_code !== null ? { errorCode: String(row.error_code) } : {}),
    ...(row.error_message !== null ? { errorMessage: String(row.error_message) } : {}),
    ...(row.committed_revision !== null ? { committedRevision: Number(row.committed_revision) } : {}),
    startedAt: String(row.started_at),
    ...(row.finished_at !== null ? { finishedAt: String(row.finished_at) } : {}),
  };
}

function mapRevisionRow(row: Record<string, unknown>): RevisionRecord {
  return {
    revision: Number(row.revision),
    projectId: String(row.project_id),
    parentRevision: row.parent_revision === null ? null : Number(row.parent_revision),
    commandId: String(row.command_id),
    sourceRev: String(row.source_rev),
    ...(typeof row.artifact_source_rev === "string" ? { artifactSourceRev: row.artifact_source_rev } : {}),
    artifactDigestHex: String(row.artifact_digest_hex),
    artifactDigestLabel: String(row.artifact_digest_label),
    evidenceId: String(row.evidence_id),
    piActiveLeafId: row.pi_active_leaf_id === null ? null : String(row.pi_active_leaf_id),
    summary: sanitizeCreatorDisplayText(String(row.summary), true),
    ...(row.verification_track === "fast_tweak" || row.verification_track === "full_gate"
      ? { verificationTrack: row.verification_track }
      : {}),
    ...(typeof row.needs_full_ship_check === "number"
      ? { needsFullShipCheck: row.needs_full_ship_check !== 0 }
      : {}),
    createdAt: String(row.created_at),
  };
}

function mapCandidateRow(row: Record<string, unknown>): AssetCandidate {
  return {
    candidateId: String(row.candidate_id),
    projectId: String(row.project_id),
    slotId: String(row.slot_id),
    providerAccountId: String(row.provider_account_id),
    idempotencyKey: String(row.idempotency_key),
    requestFingerprint: String(row.request_fingerprint),
    status: String(row.status) as AssetCandidate["status"],
    remoteStatus: String(row.remote_status) as AssetCandidate["remoteStatus"],
    localState: String(row.local_state) as AssetCandidate["localState"],
    version: Number(row.version),
    ...(row.content_hash !== null ? { contentHash: String(row.content_hash) } : {}),
    ...(row.local_path !== null ? { localPath: String(row.local_path) } : {}),
    ...(row.width !== null ? { width: Number(row.width) } : {}),
    ...(row.height !== null ? { height: Number(row.height) } : {}),
    ...(row.cost_usd !== null ? { costUsd: Number(row.cost_usd) } : {}),
    provider: String(row.provider),
    model: String(row.model),
    ...(row.provider_job_id !== null ? { providerJobId: String(row.provider_job_id) } : {}),
    ...(row.error_message !== null ? { errorMessage: String(row.error_message) } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}
