import { lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readRegularFileBounded } from "@pressmake/core";
import { SKILL_SLUG_PATTERN, type CodingSkill } from "@pressmake/protocol";
import { resolveHealthyTempDir } from "./codex/discovery.js";

const MAX_REFERENCE_DEPTH = 6;
const MAX_REFERENCE_FILES = 64;
const MAX_REFERENCE_FILE_BYTES = 256 * 1024;
const SAFE_REFERENCE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const WINDOWS_DEVICE_NAME_RE = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

export interface StageableCodingSkill extends CodingSkill {
  /** Optional skill root directory used to locate sibling `references/`. */
  readonly sourceDir?: string;
  /** Optional absolute `SKILL.md` path (e.g. from `LoadedSkillEntry`) used to locate sibling `references/`. */
  readonly filePath?: string;
}

export function formatStagedSkillsReadHint(root: string, reader: string): string {
  return `Staged skill directory for this turn: \`${root}\`. Resolve relative skill and reference paths against this directory and read them with ${reader}.`;
}

function isPathStrictlyInside(parentReal: string, candidateReal: string): boolean {
  const rel = path.relative(parentReal, candidateReal);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function isSafeEntryName(name: string): boolean {
  if (!name || name === "." || name === ".." || name.startsWith(".")) return false;
  return !/[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(name) && !WINDOWS_DEVICE_NAME_RE.test(name);
}

function getBuiltinSkillRoots(): string[] {
  const roots: string[] = [];
  for (const rel of [
    "../skills",
    "../../engines/three-3d/skills",
    "../../engines/phaser-2d/skills",
    "../../engines/godot-4/skills",
  ]) {
    try {
      roots.push(fileURLToPath(new URL(rel, import.meta.url)));
    } catch {
      // Ignore non-file URL environments.
    }
  }
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof resourcesPath === "string" && resourcesPath.trim()) {
    const runtimeRoot = path.join(resourcesPath, "pressmake-runtime");
    roots.push(
      path.join(runtimeRoot, "three-skills"),
      path.join(runtimeRoot, "skills"),
      path.join(runtimeRoot, "godot-skills"),
      path.join(runtimeRoot, "studio-skills"),
    );
  }
  return roots;
}

async function resolveSkillSourceDir(skill: StageableCodingSkill): Promise<string | null> {
  if (typeof skill.sourceDir === "string" && skill.sourceDir.trim()) {
    return path.resolve(skill.sourceDir);
  }
  if (typeof skill.filePath === "string" && skill.filePath.trim()) {
    return path.dirname(path.resolve(skill.filePath));
  }
  for (const rootDir of getBuiltinSkillRoots()) {
    const candidate = path.join(rootDir, skill.slug);
    if (!(await lstat(candidate).catch(() => null))?.isDirectory()) continue;
    const refsCandidate = path.join(candidate, "references");
    const st = await lstat(refsCandidate).catch(() => null);
    if (st && !st.isSymbolicLink() && st.isDirectory()) {
      return candidate;
    }
  }
  return null;
}

async function copyReferencesRecursive(params: {
  sourceDir: string;
  destDir: string;
  realRefsRoot: string;
  destRefsRoot: string;
  depth: number;
  copiedCount: { value: number };
  referenceFiles: Map<string, string>;
}): Promise<void> {
  if (params.depth > MAX_REFERENCE_DEPTH || params.copiedCount.value >= MAX_REFERENCE_FILES) return;
  const entries = await readdir(params.sourceDir, { withFileTypes: true }).catch(() => []);
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (params.copiedCount.value >= MAX_REFERENCE_FILES) break;
    if (!isSafeEntryName(entry.name) || entry.isSymbolicLink()) continue;

    const srcPath = path.join(params.sourceDir, entry.name);
    const srcLstat = await lstat(srcPath).catch(() => null);
    if (!srcLstat || srcLstat.isSymbolicLink()) continue;

    const realSrcPath = await realpath(srcPath).catch(() => null);
    if (!realSrcPath || !isPathStrictlyInside(params.realRefsRoot, realSrcPath)) continue;

    const destPath = path.resolve(params.destDir, entry.name);
    if (!isPathStrictlyInside(params.destRefsRoot, destPath) || params.referenceFiles.has(destPath)) continue;

    if (srcLstat.isDirectory()) {
      await mkdir(destPath, { mode: 0o700, recursive: true });
      await copyReferencesRecursive({
        ...params,
        sourceDir: realSrcPath,
        destDir: destPath,
        depth: params.depth + 1,
      });
      continue;
    }

    if (!srcLstat.isFile() || srcLstat.size > MAX_REFERENCE_FILE_BYTES) continue;
    const bytes = await readRegularFileBounded(srcPath, MAX_REFERENCE_FILE_BYTES).catch(() => null);
    if (!bytes) continue;
    await mkdir(path.dirname(destPath), { mode: 0o700, recursive: true });
    await writeFile(destPath, bytes, { flag: "wx", mode: 0o600 });
    params.copiedCount.value += 1;
    if (!bytes.includes(0)) {
      params.referenceFiles.set(destPath, bytes.toString("utf8"));
    }
  }
}

async function stageSkillReferences(
  skill: StageableCodingSkill,
  stagedSkillDir: string,
  referenceFiles: Map<string, string>,
): Promise<void> {
  const destRefsRoot = path.join(stagedSkillDir, "references");
  const copiedCount = { value: 0 };

  // Use the same reference snapshot that was selected and fingerprinted in the Studio.
  if (Array.isArray(skill.references)) {
    for (const ref of skill.references) {
      if (copiedCount.value >= MAX_REFERENCE_FILES) break;
      const slug = typeof ref.slug === "string" ? ref.slug.trim() : "";
      const name = `${slug}.md`;
      if (!SAFE_REFERENCE_SLUG_RE.test(slug) || !isSafeEntryName(name) || typeof ref.body !== "string") continue;
      if (Buffer.byteLength(ref.body, "utf8") > MAX_REFERENCE_FILE_BYTES) continue;
      const destPath = path.join(destRefsRoot, name);
      await mkdir(destRefsRoot, { mode: 0o700, recursive: true });
      await writeFile(destPath, ref.body, { encoding: "utf8", flag: "wx", mode: 0o600 });
      copiedCount.value += 1;
      referenceFiles.set(destPath, ref.body);
    }
    if (!skill.sourceDir && !skill.filePath) return;
  }

  const sourceSkillDir = await resolveSkillSourceDir(skill);
  if (sourceSkillDir && (await lstat(sourceSkillDir).catch(() => null))?.isDirectory()) {
    const realSkillDir = await realpath(sourceSkillDir).catch(() => null);
    if (realSkillDir) {
      const rawRefsDir = path.join(realSkillDir, "references");
      const refsLstat = await lstat(rawRefsDir).catch(() => null);
      if (refsLstat && !refsLstat.isSymbolicLink() && refsLstat.isDirectory()) {
        const realRefsRoot = await realpath(rawRefsDir).catch(() => null);
        if (realRefsRoot && isPathStrictlyInside(realSkillDir, realRefsRoot)) {
          await mkdir(destRefsRoot, { mode: 0o700, recursive: true });
          await copyReferencesRecursive({
            sourceDir: realRefsRoot,
            destDir: destRefsRoot,
            realRefsRoot,
            destRefsRoot,
            depth: 0,
            copiedCount,
            referenceFiles,
          });
        }
      }
    }
  }
}

export async function stageCodingSkills(skills: readonly StageableCodingSkill[]) {
  if (!skills.length) return null;
  const tempRoot = resolveHealthyTempDir();
  const root = await mkdtemp(path.join(await realpath(tempRoot).catch(() => tempRoot), "pressmake-skills-"));
  const files = new Map<string, string>();
  const referenceFiles = new Map<string, string>();
  const cleanup = () => rm(root, { recursive: true, force: true }).catch(() => {});
  try {
    for (const skill of skills) {
      if (!SKILL_SLUG_PATTERN.test(skill.slug)) throw new Error(`Invalid coding skill slug: ${skill.slug}`);
      const dir = path.join(root, skill.slug);
      const file = path.join(dir, "SKILL.md");
      // The slug is shared by both adapters; a creator's display name can be free-form or duplicated.
      const markdown = [
        "---",
        `name: ${JSON.stringify(skill.slug)}`,
        `description: ${JSON.stringify(skill.description || skill.slug)}`,
        ...(skill.disableModelInvocation ? ["disable-model-invocation: true"] : []),
        "---",
        "",
        skill.body,
        "",
      ].join("\n");
      await mkdir(dir, { mode: 0o700 });
      await writeFile(file, markdown, { encoding: "utf8", flag: "wx", mode: 0o600 });
      files.set(file, markdown);
      await stageSkillReferences(skill, dir, referenceFiles);
    }
    return { root, files, referenceFiles, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
