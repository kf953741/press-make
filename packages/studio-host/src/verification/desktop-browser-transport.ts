import { canonicalJson, type BuiltArtifact } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import type { BrowserActionBinding } from "./browser-verification-adapter.js";
import {
  VerificationEnvironmentProfileSchema,
  type SharedVerificationSuite,
  type VerificationDriver,
  type VerificationEnvironmentProfile,
  type VerificationMilestoneKind,
  type VerificationMilestoneObservation,
  type VerificationMilestoneSpec,
} from "./verification-contract.js";

/**
 * Serializable request passed from the sandboxed StudioHost worker to an injected
 * browser verification transport (e.g. Desktop Main's Electron offscreen BrowserWindow
 * runner, which executes real dual-viewport verification with ZERO `playwright-core` dependency).
 */
export interface SharedBrowserVerificationTransportRequest {
  readonly artifact: BuiltArtifact;
  readonly startSceneId: string;
  readonly requiresWebGL: boolean;
  readonly requireHardware3D?: boolean;
  readonly bootTimeoutMs?: number;
  readonly suite: SharedVerificationSuite;
  readonly milestones: readonly VerificationMilestoneSpec[];
  readonly seed: number;
  readonly actionBindings?: Readonly<Record<string, BrowserActionBinding>>;
  readonly bookmarksByMilestone?: Readonly<
    Partial<Record<VerificationMilestoneKind, Readonly<Record<string, unknown>>>>
  >;
}

export interface SharedBrowserVerificationTransport {
  readonly driverKind: "browser_electron" | "browser_playwright";
  readonly driverVersion: string;
  resolveEnvironmentProfile(
    input: Pick<SharedBrowserVerificationTransportRequest, "requiresWebGL" | "requireHardware3D">,
    signal?: AbortSignal,
  ): Promise<VerificationEnvironmentProfile>;
  runMilestones(
    request: SharedBrowserVerificationTransportRequest,
    signal?: AbortSignal,
  ): Promise<readonly VerificationMilestoneObservation[]>;
}

export interface TransportBrowserVerificationDriverOptions {
  readonly transport: SharedBrowserVerificationTransport;
  readonly artifact: BuiltArtifact;
  readonly startSceneId?: string;
  readonly requiresWebGL?: boolean;
  readonly requireHardware3D?: boolean;
  readonly bootTimeoutMs?: number;
  readonly actionBindings?: Readonly<Record<string, BrowserActionBinding>>;
  readonly bookmarksByMilestone?: Readonly<
    Partial<Record<VerificationMilestoneKind, Readonly<Record<string, unknown>>>>
  >;
}

/**
 * Adapts an injected `SharedBrowserVerificationTransport` (such as Desktop's
 * Electron offscreen browser verifier) into a `VerificationDriver` consumable by
 * `VerificationScheduler` + `CasVerificationEvidenceStore` without dynamically
 * importing `@pressmake/playtest` or `playwright-core`.
 */
export function createTransportBrowserVerificationDriver(
  rawOptions: TransportBrowserVerificationDriverOptions,
): VerificationDriver {
  const transport = rawOptions.transport;
  const artifact = structuredClone(rawOptions.artifact);
  const actionBindings = rawOptions.actionBindings
    ? structuredClone(rawOptions.actionBindings)
    : undefined;
  const bookmarksByMilestone = rawOptions.bookmarksByMilestone
    ? structuredClone(rawOptions.bookmarksByMilestone)
    : undefined;
  const startSceneId = rawOptions.startSceneId ?? "main";
  const requiresWebGL = Boolean(rawOptions.requiresWebGL);
  const requireHardware3D = rawOptions.requireHardware3D;
  const bootTimeoutMs =
    rawOptions.bootTimeoutMs !== undefined
      ? Math.max(2000, rawOptions.bootTimeoutMs)
      : undefined;

  const baseEnvProfile: VerificationEnvironmentProfile = VerificationEnvironmentProfileSchema.parse({
    driverKind: transport.driverKind,
    os: process.platform,
    browserVersion:
      transport.driverKind === "browser_electron" ? "electron-chromium" : "playwright-chromium",
    deviceClass: "desktop_viewport_emulation",
    viewport: "desktop_and_mobile",
    renderMode: "unknown",
    gpuRenderer: "unmeasured",
    inputMode: "keyboard_mouse_and_touch",
    isRealTargetDevice: false,
  });

  const execute = async (input: {
    readonly suite: SharedVerificationSuite;
    readonly milestones: readonly VerificationMilestoneSpec[];
    readonly seed: number;
    readonly signal?: AbortSignal;
  }): Promise<readonly VerificationMilestoneObservation[]> => {
    input.signal?.throwIfAborted();
    const request: SharedBrowserVerificationTransportRequest = {
      artifact,
      startSceneId,
      requiresWebGL,
      ...(requireHardware3D !== undefined ? { requireHardware3D } : {}),
      ...(bootTimeoutMs !== undefined ? { bootTimeoutMs } : {}),
      suite: input.suite,
      milestones: input.milestones,
      seed: input.seed,
      ...(actionBindings ? { actionBindings } : {}),
      ...(bookmarksByMilestone ? { bookmarksByMilestone } : {}),
    };
    const observations = await transport.runMilestones(request, input.signal);
    input.signal?.throwIfAborted();
    for (const obs of observations) {
      if (obs.driverKind !== transport.driverKind) {
        throw new Error(
          `Shared browser transport returned mismatched driverKind "${obs.driverKind}" (expected "${transport.driverKind}")`,
        );
      }
      if (obs.mobileObservation && obs.mobileObservation.driverKind !== transport.driverKind) {
        throw new Error(
          `Shared browser transport returned mismatched mobile driverKind "${obs.mobileObservation.driverKind}" (expected "${transport.driverKind}")`,
        );
      }
      if (!obs.mobileObservation || obs.mobileObservation.milestone !== obs.milestone) {
        throw new Error(`Shared browser transport did not return an independent mobile observation for "${obs.milestone}"`);
      }
    }
    return observations;
  };

  return {
    driverKind: transport.driverKind,
    driverVersion: transport.driverVersion,
    artifactDigest: artifact.artifactDigestHex,
    environmentProfile: baseEnvProfile,
    async resolveEnvironmentProfile(signal) {
      signal?.throwIfAborted();
      const resolved = VerificationEnvironmentProfileSchema.parse(
        await transport.resolveEnvironmentProfile(
          {
            requiresWebGL,
            ...(requireHardware3D !== undefined ? { requireHardware3D } : {}),
          },
          signal,
        ),
      );
      if (resolved.driverKind !== transport.driverKind) {
        throw new Error(
          `Shared browser transport resolved mismatched driverKind "${resolved.driverKind}" (expected "${transport.driverKind}")`,
        );
      }
      if (resolved.isRealTargetDevice) {
        throw new Error(
          "Desktop shared browser verification transport must honestly report isRealTargetDevice=false",
        );
      }
      return resolved;
    },
    prepareRun(milestones) {
      const bmDigest = sha256Hex(
        canonicalJson({
          artifactDigestHex: artifact.artifactDigestHex,
          startSceneId,
          actionBindings: actionBindings ?? null,
          bookmarks: milestones.map((m) => [m.milestone, bookmarksByMilestone?.[m.milestone] ?? null]),
        }),
      );
      return {
        bookmarkDigest: bmDigest,
        runMilestones: execute,
      };
    },
    runMilestones: execute,
  };
}
