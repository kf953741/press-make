import { existsSync, lstatSync, renameSync, unlinkSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertSafeRelativePosixPath, assertTrackedSourcePath, AssetsManifestSchema } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  buildBlenderChildEnv,
  discoverBlenderCli,
  runProcessCollect,
  type BlenderSpawnSpec,
} from "./blender-tools.js";
import { findModel3dSlotsAtPath } from "./glb-generator.js";
import { DEFAULT_MAX_GLB_FILE_BYTES, inspectGlbBuffer, type GlbInspectionReport } from "./glb.js";
import { inspectGlbSmoothNormals } from "./kitbash-pipeline.js";
import {
  ensureParentDirsNoSymlink,
  assertNoSymlinkPathSync,
  createRestrictedWorkspaceOps,
  readRegularFileBounded,
  withWorkspaceFileLocks,
  resolveWorkspacePath,
} from "./sandbox.js";

const CORE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export function resolveActorScriptPath(configuredScriptPath?: string): string {
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const script = "process_actor_glb.py";
  const candidates = [configuredScriptPath, process.env.PRESSMAKE_PROCESS_ACTOR_SCRIPT,
    resources && path.join(resources, "pressmake-runtime", "scripts", script),
    path.resolve(path.dirname(process.argv[1] ?? process.execPath), "../scripts", script),
    path.join(CORE_ROOT, "scripts", script)];
  for (const candidate of candidates) {
    if (candidate && path.isAbsolute(candidate) && !candidate.split(/[\\/]/).some(part => part.toLowerCase() === "app.asar")
        && existsSync(candidate) && lstatSync(candidate).isFile()) return candidate;
  }
  throw new Error("Cannot locate the unpacked PressMake actor processor");
}

export type ActorRole = "humanoid_actor" | "vehicle_prop" | "environment_prop";
export type ActorStylePreset = "pbr" | "cel-stylized";
export type ActorStyleMode = "stylized-cel" | "unbound-neon" | "pbr";

export interface ActorContractFile {
  schemaVersion: 1;
  actorId: string;
  role: ActorRole;
  stylePreset: ActorStylePreset;
  styleMode?: ActorStyleMode;
  hasSmoothNormals?: boolean;
  sourceGlbPath: string;
  sourceGlbSha256: string;
  heightMeters: number;
  recommendedScale: number;
  pivotOffsetY: number;
  pivotGrounded: boolean;
  skinCount: number;
  jointCount: number;
  hasSkinningAttributes: boolean;
  humanoidRigCoverage: number;
  readyForAnimation: boolean;
  boneMap: Record<string, string>;
  sockets: {
    footLeft: [number, number, number];
    footRight: [number, number, number];
    backpack: [number, number, number];
    handRight: [number, number, number];
    head: [number, number, number];
  };
  collider: {
    kind: "capsule" | "box";
    radius: number;
    height: number;
    width: number;
    depth: number;
  };
  pipelineVersion: string;
  warnings: string[];
}

export function validateActorContractFile(raw: unknown): ActorContractFile {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid actor contract: expected object");
  }
  const c = raw as Record<string, unknown>;
  if (c.schemaVersion !== 1 || typeof c.actorId !== "string" || !c.actorId.trim()) {
    throw new Error("Invalid actor contract: missing schemaVersion=1 or actorId");
  }
  if (c.role !== "humanoid_actor" && c.role !== "vehicle_prop" && c.role !== "environment_prop") {
    throw new Error(`Invalid actor contract role: ${String(c.role)}`);
  }
  if (typeof c.heightMeters !== "number" || !Number.isFinite(c.heightMeters) || c.heightMeters <= 0) {
    throw new Error("Invalid actor contract heightMeters");
  }
  if (typeof c.sourceGlbSha256 !== "string" || !/^[a-f0-9]{64}$/i.test(c.sourceGlbSha256)) {
    throw new Error("Invalid actor contract sourceGlbSha256");
  }
  const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  if (!finite(c.recommendedScale) || c.recommendedScale <= 0 || !finite(c.pivotOffsetY)) throw new Error("Invalid actor scale or pivot");
  const sockets = c.sockets as Record<string, unknown> | undefined;
  for (const key of ["footLeft", "footRight", "backpack", "handRight", "head"]) {
    const v = sockets?.[key];
    if (!Array.isArray(v) || v.length !== 3 || !v.every(finite)) throw new Error("Invalid actor socket: " + key);
  }
  const collider = c.collider as Record<string, unknown> | undefined;
  if (!collider || !["box", "capsule"].includes(String(collider.kind)) ||
      !["height", "width", "depth", "radius"].every(key => finite(collider[key]) && collider[key] > 0)) {
    throw new Error("Invalid actor collider");
  }
  if (!c.boneMap || typeof c.boneMap !== "object" || Array.isArray(c.boneMap)) throw new Error("Invalid actor bone map");
  if (typeof c.sourceGlbPath !== "string" || !assertSafeRelativePosixPath(c.sourceGlbPath).toLowerCase().endsWith(".glb") ||
      !["pbr", "cel-stylized"].includes(String(c.stylePreset)) ||
      (c.styleMode !== undefined && !["stylized-cel", "unbound-neon", "pbr"].includes(String(c.styleMode))) ||
      (c.hasSmoothNormals !== undefined && typeof c.hasSmoothNormals !== "boolean") ||
      typeof c.pipelineVersion !== "string" ||
      !Array.isArray(c.warnings) || !c.warnings.every(w => typeof w === "string") ||
      !["skinCount", "jointCount"].every(k => Number.isSafeInteger(c[k]) && Number(c[k]) >= 0) ||
      !finite(c.humanoidRigCoverage) || c.humanoidRigCoverage < 0 || c.humanoidRigCoverage > 1 ||
      !["readyForAnimation","pivotGrounded","hasSkinningAttributes"].every(k => typeof c[k] === "boolean")) {
    throw new Error("Invalid actor contract metadata");
  }
  const names = Object.values(c.boneMap);
  if (names.some(v => typeof v !== "string" || !v) || new Set(names).size !== names.length) throw new Error("Duplicate or invalid actor bone");
  return c as unknown as ActorContractFile;
}

const CANONICAL_BONE_MATCHERS: ReadonlyArray<{ canonical: string; patterns: readonly string[] }> = [
  { canonical: "hips", patterns: ["hips", "hip", "pelvis", "root_hips"] },
  { canonical: "spine", patterns: ["spine", "spine1", "waist"] },
  { canonical: "spine1", patterns: ["spine1", "spine_01", "chest"] },
  { canonical: "spine2", patterns: ["spine2", "spine_02", "chest", "upperchest"] },
  { canonical: "neck", patterns: ["neck"] },
  { canonical: "head", patterns: ["head"] },
  { canonical: "upperarm_l", patterns: ["upperarm_l", "arm_upperl", "leftarm", "arm_l", "shoulder_l"] },
  { canonical: "lowerarm_l", patterns: ["lowerarm_l", "arm_lowerl", "leftforearm", "forearm_l"] },
  { canonical: "hand_l", patterns: ["hand_l", "handl", "lefthand"] },
  { canonical: "upperarm_r", patterns: ["upperarm_r", "arm_upperr", "rightarm", "arm_r", "shoulder_r"] },
  { canonical: "lowerarm_r", patterns: ["lowerarm_r", "arm_lowerr", "rightforearm", "forearm_r"] },
  { canonical: "hand_r", patterns: ["hand_r", "handr", "righthand"] },
  { canonical: "thigh_l", patterns: ["thigh_l", "leg_upperl", "leftupleg", "upleg_l"] },
  { canonical: "calf_l", patterns: ["calf_l", "leg_lowerl", "leftleg", "shin_l", "lowerleg_l"] },
  { canonical: "foot_l", patterns: ["foot_l", "footl", "leftfoot"] },
  { canonical: "thigh_r", patterns: ["thigh_r", "leg_upperr", "rightupleg", "upleg_r"] },
  { canonical: "calf_r", patterns: ["calf_r", "leg_lowerr", "rightleg", "shin_r", "lowerleg_r"] },
  { canonical: "foot_r", patterns: ["foot_r", "footr", "rightfoot"] },
];

function cleanBoneToken(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9_]/g, "");
}

export function buildActorContractFromInspection(params: {
  actorId: string;
  role: ActorRole;
  stylePreset: ActorStylePreset;
  styleMode?: ActorStyleMode;
  hasSmoothNormals?: boolean;
  sourceGlbPath: string;
  sourceGlbSha256: string;
  targetHeightMeters?: number;
  inspection: GlbInspectionReport;
}): ActorContractFile {
  const { inspection, role } = params;
  const targetHeight = params.targetHeightMeters ?? (role === "humanoid_actor" ? 1.75 : 1.0);
  const rawHeight = inspection.heightMeters && inspection.heightMeters > 0.001 ? inspection.heightMeters : targetHeight;
  const recommendedScale = Number((targetHeight / rawHeight).toFixed(4));
  const minY = inspection.bounds ? inspection.bounds.min[1] : 0;
  const pivotOffsetY = Number((-minY * recommendedScale).toFixed(4));

  const boneMap: Record<string, string> = {};
  const used = new Set<string>();
  const matchers = [...CANONICAL_BONE_MATCHERS, ...[
    "root", "clavicle_l", "clavicle_r", "index1_l", "index2_l", "thumb1_l", "index1_r", "index2_r",
    "thumb1_r", "toe_l", "toe_r", "backpack_socket", "board_socket", "hand_item_l", "hand_item_r",
    "cape_root", "cape_mid", "cape_tip",
  ].map(canonical => ({ canonical, patterns: [canonical] }))];
  // Reserve exact canonical names before assigning importer-specific aliases.
  for (const exact of [true, false]) {
    for (const { canonical, patterns } of matchers) {
      if (boneMap[canonical]) continue;
      const match = inspection.jointNames.find(name => !used.has(name) && (exact
        ? cleanBoneToken(name) === canonical : patterns.some(p => cleanBoneToken(name).endsWith(p))));
      if (match) { boneMap[canonical] = match; used.add(match); }
    }
  }

  const h = targetHeight;
  const rawW = inspection.bounds ? inspection.bounds.size[0] * recommendedScale : h * 0.42;
  const rawD = inspection.bounds ? inspection.bounds.size[2] * recommendedScale : h * 0.34;
  const width = Number(Math.max(0.2, rawW).toFixed(3));
  const depth = Number(Math.max(0.2, rawD).toFixed(3));
  const radius = Number(Math.max(0.18, Math.min(width, depth) * 0.45).toFixed(3));

  const warnings = [...inspection.warnings];
  const readyForAnimation = inspection.vertexCount > 0 && (inspection.heightMeters ?? 0) > 0 && (
    role !== "humanoid_actor" ||
    (inspection.skinCount > 0 &&
      inspection.hasSkinningAttributes &&
      inspection.jointCount >= 12 &&
      inspection.humanoidRigCoverage >= 0.65));

  if (role === "humanoid_actor" && !readyForAnimation) {
    warnings.push(
      `Humanoid actor lacks animation-ready skinning (skins=${inspection.skinCount}, joints=${inspection.jointCount}, coverage=${Math.round(inspection.humanoidRigCoverage * 100)}%). Run with Blender autoRig=true or pair with a verified articulated rig.`,
    );
  }
  if (!inspection.pivotGrounded) {
    warnings.push(
      `Actor pivot is not grounded (minY=${minY.toFixed(3)}m); apply pivotOffsetY=${pivotOffsetY}m at runtime or normalize in Blender.`,
    );
  }

  return validateActorContractFile({
    schemaVersion: 1,
    actorId: params.actorId,
    role,
    stylePreset: params.stylePreset,
    ...(params.styleMode ? { styleMode: params.styleMode } : {}),
    ...(params.hasSmoothNormals !== undefined ? { hasSmoothNormals: params.hasSmoothNormals } : {}),
    sourceGlbPath: params.sourceGlbPath,
    sourceGlbSha256: params.sourceGlbSha256,
    heightMeters: Number(targetHeight.toFixed(4)),
    recommendedScale,
    pivotOffsetY,
    pivotGrounded: inspection.pivotGrounded,
    skinCount: inspection.skinCount,
    jointCount: inspection.jointCount,
    hasSkinningAttributes: inspection.hasSkinningAttributes,
    humanoidRigCoverage: inspection.humanoidRigCoverage,
    readyForAnimation,
    boneMap,
    sockets: {
      footLeft: [-0.14, 0.04, -0.18],
      footRight: [0.14, 0.04, 0.18],
      backpack: [0, Number((h * 0.68).toFixed(3)), Number((depth * 0.36).toFixed(3))],
      handRight: [Number((width * 0.44).toFixed(3)), Number((h * 0.52).toFixed(3)), 0],
      head: [0, Number((h * 0.91).toFixed(3)), 0],
    },
    collider: {
      kind: role === "humanoid_actor" ? "capsule" : "box",
      radius,
      height: Number(h.toFixed(3)),
      width,
      depth,
    },
    pipelineVersion: "pressmake-actor-v1",
    warnings,
  });
}

export interface ProcessActorGlbOptions {
  workspaceDir: string;
  inputRelPath: string;
  outputRelPath?: string;
  contractRelPath?: string;
  actorId?: string;
  role?: ActorRole;
  stylePreset?: ActorStylePreset;
  styleMode?: ActorStyleMode;
  bakeSmoothNormals?: boolean;
  targetHeightMeters?: number;
  autoRig?: boolean;
  configuredBlenderPath?: string;
  scriptPath?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Optional test hook to invoke a controlled helper instead of system Blender. */
  spawnSpec?: BlenderSpawnSpec;
}

export interface ProcessActorGlbResult {
  ok: true;
  mode: "blender-normalized" | "contract-sidecar";
  inputPath: string;
  outputPath: string;
  contractPath: string;
  outputSha256: string;
  blenderVersion: string | null;
  readyForAnimation: boolean;
  inspection: GlbInspectionReport;
  contract: ActorContractFile;
  warnings: string[];
}

const manifestPath = "src/assets.manifest.json";

function validateDestination(file: string): void {
  assertNoSymlinkPathSync(file, { leaf: "file", allowMissing: true });
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (existing && existing.nlink !== 1) throw new Error("Actor destination has multiple hard links: " + file);
}

async function publishActorFiles(root: string, files: Map<string, Buffer>, signal?: AbortSignal): Promise<void> {
  const staged: { destination: string; directory: string; next: string; backup?: string; published: boolean }[] = [];
  try {
    for (const [relative, bytes] of files) {
      const destination = await resolveWorkspacePath(root, relative, { allowMissingLeaf: true });
      validateDestination(destination);
      const parent = await ensureParentDirsNoSymlink(root, relative.split("/"));
      assertNoSymlinkPathSync(parent, { leaf: "directory" });
      const directory = await mkdtemp(path.join(parent, ".pm-actor-"));
      const next = path.join(directory, "next");
      const entry: typeof staged[number] = { destination, directory, next, published: false };
      staged.push(entry);
      assertNoSymlinkPathSync(directory, { leaf: "directory" });
      await writeFile(next, bytes, { flag: "wx", mode: 0o600, signal });
      if (existsSync(destination)) {
        const previous = await readRegularFileBounded(destination, DEFAULT_MAX_GLB_FILE_BYTES, signal);
        entry.backup = path.join(directory, "previous");
        await writeFile(entry.backup, previous, { flag: "wx", mode: 0o600, signal });
      }
    }
    signal?.throwIfAborted();
    for (const entry of staged) {
      validateDestination(entry.destination);
      validateDestination(entry.next);
      renameSync(entry.next, entry.destination);
      entry.published = true;
    }
  } catch (err) {
    for (const entry of staged.reverse()) {
      if (!entry.published) continue;
      validateDestination(entry.destination);
      if (entry.backup) {
        validateDestination(entry.backup);
        renameSync(entry.backup, entry.destination);
      } else unlinkSync(entry.destination);
    }
    throw err;
  } finally {
    for (const { directory } of staged) {
      assertNoSymlinkPathSync(directory, { leaf: "directory" });
      await rm(directory, { recursive: true, force: true });
    }
  }
}

function inspectActor(bytes: Buffer, signal?: AbortSignal): GlbInspectionReport {
  const report = inspectGlbBuffer(bytes, signal ? { signal } : {});
  if (!report.selfContained) throw new Error("Actor requires a self-contained GLB with embedded buffers and images");
  return report;
}

export async function processActorGlbInWorkspace(options: ProcessActorGlbOptions): Promise<ProcessActorGlbResult> {
  const inputPath = assertSafeRelativePosixPath(options.inputRelPath);
  const outputPath = assertTrackedSourcePath(options.outputRelPath ?? inputPath);
  if (![inputPath, outputPath].every(p => /\.glb$/i.test(p))) throw new Error("Actor input and output must end in .glb");
  const contractPath = assertTrackedSourcePath(options.contractRelPath ?? outputPath.replace(/\.glb$/i, ".actor.json"));
  const paths = [inputPath, outputPath, contractPath, manifestPath];
  const folded = paths.map(p => p.normalize("NFC").toLowerCase());
  if (!/\.json$/i.test(contractPath) || folded.filter(p => p === folded[2]).length !== 1 ||
      (folded[0] === folded[1] && inputPath !== outputPath) ||
      folded.some(p => folded.some(q => q.startsWith(p + "/")))) throw new Error("Actor paths must be distinct files");
  const absInput = await resolveWorkspacePath(options.workspaceDir, inputPath);
  const root = await realpath(options.workspaceDir);
  for (const rel of paths.slice(1)) validateDestination(await resolveWorkspacePath(root, rel, { allowMissingLeaf: true }));
  const role = options.role ?? "humanoid_actor";
  const styleMode = options.styleMode ?? (options.stylePreset === "cel-stylized" ? "stylized-cel" : "pbr");
  if (!["stylized-cel", "unbound-neon", "pbr"].includes(styleMode)) {
    throw new Error(`Invalid actor styleMode: ${String(styleMode)}`);
  }
  const stylePreset: ActorStylePreset = styleMode === "stylized-cel" ? "cel-stylized" : "pbr";
  const targetHeight = options.targetHeightMeters ?? (role === "humanoid_actor" ? 1.75 : 1.0);
  if (!Number.isFinite(targetHeight) || targetHeight <= 0) throw new Error("Invalid actor target height");
  const actorId = options.actorId?.trim() || path.basename(outputPath, path.extname(outputPath));
  const signal = options.signal;
  const input = await readRegularFileBounded(absInput, DEFAULT_MAX_GLB_FILE_BYTES, signal);
  let bytes = input;
  let inspection = inspectActor(input, signal);
  let hasSmoothNormals = inspectGlbSmoothNormals(input);
  let mode: ProcessActorGlbResult["mode"] = "contract-sidecar";
  let blenderVersion: string | null = null;
  const warnings: string[] = [];
  const wantsSmoothNormals = Boolean(options.bakeSmoothNormals || styleMode === "stylized-cel");
  const needsStylePass = Boolean(
    (wantsSmoothNormals && !hasSmoothNormals) ||
    styleMode !== "pbr",
  );
  const needsBlender = options.autoRig || !inspection.pivotGrounded ||
    Math.abs((inspection.heightMeters ?? 0) - targetHeight) > 0.002 ||
    (role === "humanoid_actor" && !inspection.hasSkinningAttributes) ||
    needsStylePass;
  if (needsBlender) {
    const blender = options.spawnSpec
      ? { compatible: true, binaryPath: options.spawnSpec.command, version: "test-helper" }
      : await discoverBlenderCli({
          ...(options.configuredBlenderPath ? { configuredPath: options.configuredBlenderPath } : {}),
          ...(signal ? { signal } : {}),
        });
    if (blender.compatible && blender.binaryPath) {
      const script = resolveActorScriptPath(options.scriptPath);
      const temp = await mkdtemp(path.join(await realpath(os.tmpdir()), "pm-actor-"));
      try {
        const source = path.join(temp, "source.glb"), output = path.join(temp, "actor.glb");
        await writeFile(source, input, { flag: "wx", mode: 0o600, signal });
        const args = options.spawnSpec?.args ?? ["--background", "--factory-startup", "--disable-autoexec", "--python-exit-code", "1", "--python", script];
        const extraFlags = ["--style-mode", styleMode];
        if (options.bakeSmoothNormals) extraFlags.push("--bake-smooth-normals");
        const run = await runProcessCollect(blender.binaryPath, [...args, "--", source, output, role, String(targetHeight), options.autoRig ? "1" : "0", stylePreset, ...extraFlags], {
          cwd: temp, env: buildBlenderChildEnv(), timeoutMs: options.timeoutMs ?? 120_000, ...(signal ? { signal } : {}),
        });
        signal?.throwIfAborted();
        if (run.code !== 0 || run.timedOut) throw new Error("Blender actor normalization failed: " + (run.stderr || run.stdout).slice(-1200));
        bytes = await readRegularFileBounded(output, DEFAULT_MAX_GLB_FILE_BYTES, signal);
        inspection = inspectActor(bytes, signal);
        hasSmoothNormals = inspectGlbSmoothNormals(bytes);
        const tolerance = Math.max(0.002, targetHeight * 0.005);
        if (!inspection.bounds || Math.abs(inspection.bounds.min[1]) > tolerance || Math.abs(inspection.bounds.max[1]-targetHeight) > tolerance) {
          throw new Error("Exported actor world bounds do not match the requested ground and height");
        }
        mode = "blender-normalized";
        blenderVersion = blender.version;
      } finally { await rm(temp, { recursive: true, force: true }); }
    } else warnings.push("Blender 4.0+ unavailable. Use the actor contract for runtime normalization.");
  }

  const outputSha256 = sha256Hex(bytes);
  const contract = buildActorContractFromInspection({
    actorId,
    role,
    stylePreset,
    styleMode,
    hasSmoothNormals,
    sourceGlbPath: outputPath,
    sourceGlbSha256: outputSha256,
    targetHeightMeters: targetHeight,
    inspection,
  });
  contract.warnings.push(...warnings);
  validateActorContractFile(contract);
  await withWorkspaceFileLocks(root, paths, async () => {
    signal?.throwIfAborted();
    if (!input.equals(await readRegularFileBounded(absInput, DEFAULT_MAX_GLB_FILE_BYTES, signal))) throw new Error("Actor input changed during processing");
    const files = new Map<string, Buffer>();
    if (inputPath !== outputPath || bytes !== input) files.set(outputPath, bytes);
    files.set(contractPath, Buffer.from(JSON.stringify(contract, null, 2) + "\n"));
    const manifestAbs = await resolveWorkspacePath(root, manifestPath, { allowMissingLeaf: true });
    if (existsSync(manifestAbs)) {
      const manifest = AssetsManifestSchema.parse(JSON.parse((await readRegularFileBounded(manifestAbs, 2 * 1024 * 1024)).toString("utf8")));
      const matches = await findModel3dSlotsAtPath(createRestrictedWorkspaceOps(root), manifest.slots, outputPath);
      if (matches.some(slot => slot.adoptedHash !== outputSha256)) {
        for (const slot of matches) slot.adoptedHash = outputSha256;
        files.set(manifestPath, Buffer.from(JSON.stringify(manifest, null, 2) + "\n"));
      }
    }
    await publishActorFiles(root, files, signal);
  });
  return { ok: true, mode, inputPath, outputPath, contractPath, outputSha256, blenderVersion,
    readyForAnimation: contract.readyForAnimation, inspection, contract, warnings: contract.warnings };
}
