import type { ExperienceProbe } from "./creative.js";
import type { BuiltArtifact, RunLimits, ServingProfile, ValidationReport } from "./artifact.js";
import type { LookPresetId, SceneAuditPolicy, WorldThemeId } from "./look-spec.js";

export type EngineId = "phaser-2d" | "three-3d" | "godot-4" | (string & {});

export interface ViewportPreset {
  id: "desktop" | "mobile" | "mobile-landscape";
  width: number;
  height: number;
  isMobile: boolean;
  hasTouch: boolean;
}

export const DESKTOP_VIEWPORT_PRESET: ViewportPreset = Object.freeze({
  id: "desktop",
  width: 1280,
  height: 720,
  isMobile: false,
  hasTouch: false,
});

export const MOBILE_PORTRAIT_VIEWPORT_PRESET: ViewportPreset = Object.freeze({
  id: "mobile",
  width: 390,
  height: 844,
  isMobile: true,
  hasTouch: true,
});

export const MOBILE_LANDSCAPE_VIEWPORT_PRESET: ViewportPreset = Object.freeze({
  id: "mobile-landscape",
  width: 844,
  height: 390,
  isMobile: true,
  hasTouch: true,
});

export interface PlaytestProfile {
  engineId: EngineId;
  skeletonId?: string;
  /** Gameplay identity when a prompt-routed runtime uses a shared scaffold. */
  archetypeId?: string;
  /** Optional versioned 3D art-direction preset bound to this project/profile. */
  lookPreset?: LookPresetId;
  /** Optional decoupled world theme bound alongside lookPreset. */
  worldTheme?: WorldThemeId;
  /** Host-owned V2 scene audit requirements. An absent policy preserves legacy V1. */
  sceneAuditPolicy?: SceneAuditPolicy;
  requireHardware3D?: boolean;
  requiresAnimatedRig?: boolean;
  requiresSurfaceTrails?: boolean;
  requireAudioResponse?: boolean;
  actorContact?: "grounded" | "mounted";
  viewports: readonly ViewportPreset[];
  bootTimeoutMs: number;
  requiresWebGL: boolean;
  requiresPressMakeHook: boolean;
  /**
   * Explicitly authorizes promoting `boot_smoke_only` artifacts (must remain false for
   * games with mandatory gameplay assertions).
   */
  allowSmokePromotion?: boolean;
  mandatoryAssertions: readonly string[];
  waivedConsolePatterns?: readonly string[];
  /** Gameplay verification contract (`"action"` default; `"sandbox-pointer"` for click/drag builders & puzzles; `"generic-interactive"` for any interactive game without action-specific metrics). */
  gameplayMode?: "action" | "sandbox-pointer" | "generic-interactive";
  /** Per-build diagnostic inputs, derived from the sealed design, separate from trusted policy. */
  experienceProbe?: ExperienceProbe;
  defaultSeed: number;
  defaultSceneId: string;
}

export interface ProjectMeta {
  projectId: string;
  name: string;
  engineId: EngineId;
  skeletonId: string;
  archetypeId?: string;
  preparedOriginal?: true | undefined;
  lookPreset?: LookPresetId;
  worldTheme?: WorldThemeId;
  sceneAuditPolicy?: SceneAuditPolicy;
  servingProfile: ServingProfile;
  createdAt: string;
}

export interface EngineEnvironmentStatus {
  available: boolean;
  version?: string;
  executablePath?: string;
  details?: string;
}

export interface EngineCompileResult {
  validation: ValidationReport;
  artifact?: BuiltArtifact;
  compilerVersion: string;
  runtimePackVersion: string;
}

/**
 * Engine-agnostic adapter contract locked on Day 1.
 * `packages/core` must never import Phaser, Three.js, or Godot specifics directly.
 */
export interface EngineAdapter {
  readonly id: EngineId;
  readonly displayName: string;
  readonly compilerVersion?: string;
  /** Content identity of installed compiler adapter and runtime dependencies. */
  getCompilationFingerprint?(): Promise<string>;
  readonly runtimePackVersion?: string;
  detectEnvironment?(): Promise<EngineEnvironmentStatus>;
  scaffold(targetDir: string, skeletonId: string, projectName: string): Promise<void>;
  /** Optional controlled pre-edit migration/preparation hook invoked on the isolated candidate copy BEFORE edits & source snapshot. */
  prepareCandidateWorkspace?(workspaceDir: string): Promise<void>;
  validate(workspaceDir: string, limits: RunLimits): Promise<ValidationReport>;
  build(stagingDir: string, outDir: string, limits: RunLimits): Promise<BuiltArtifact>;
  /** Optional single-pass validate+build sharing one compiler invocation without weakening any schema/resolver/hash check. */
  validateAndBuild?(stagingDir: string, outDir: string, limits: RunLimits): Promise<EngineCompileResult>;
  playtestProfile(project: ProjectMeta): PlaytestProfile;
  skillsDir(): string;
}
