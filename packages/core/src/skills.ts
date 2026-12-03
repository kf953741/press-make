import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  MAX_SKILL_FILE_BYTES,
  SKILL_SLUG_PATTERN,
  findThreeRuntimeArchetype,
  formatLookSpecPromptBlock,
  getLookSpecForPreset,
  parseSkillMentions,
  resolveArchetypeSkills,
  resolveLookSpecForPrompt,
  type ProjectMeta,
  type CodingSkill,
  type ProjectSkillScope,
  type ProjectSkillSummary,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { parseDocument } from "yaml";
import {
  SandboxViolationError,
  assertNoSymlinkPath,
  assertNoSymlinkPathSync,
  readRegularFileBounded,
  renameWithWindowsRetry,
} from "./sandbox.js";

export { MAX_SKILL_FILE_BYTES };
export const MAX_DISCOVERED_SKILLS = 64;
export const MAX_INVOKED_SKILLS_PROMPT_CHARS = 24_000;

export interface LoadedSkillEntry extends ProjectSkillSummary, CodingSkill {
  filePath: string;
  content: string;
  body: string;
  sha256Hex: string;
}

function clipText(text: string, limit: number): string {
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
}

function parseSkillMarkdown(raw: string, slug: string) {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  let fields: Record<string, unknown> = {};
  let body = lines.join("\n").trim();
  if (lines[0] === "---") {
    const closeIndex = lines.indexOf("---", 1);
    if (closeIndex === -1) throw new Error("Skill frontmatter is missing its closing delimiter");
    const doc = parseDocument(lines.slice(1, closeIndex).join("\n"), { schema: "core" });
    if (doc.errors.length) throw doc.errors[0];
    const parsed: unknown = doc.toJS({ maxAliasCount: 0 });
    if (parsed !== null && (typeof parsed !== "object" || Array.isArray(parsed))) {
      throw new Error("Skill frontmatter must be a YAML mapping");
    }
    if (parsed) fields = parsed as Record<string, unknown>;
    body = lines.slice(closeIndex + 1).join("\n").trim();
  }
  if (!body) throw new Error("Skill markdown instructions cannot be empty");
  const name = typeof fields.name === "string" ? fields.name.trim() : "";
  const description = typeof fields.description === "string" ? fields.description.trim() : "";
  const firstBodyLine = body.split("\n").map((line) => line.trim()).find((line) => line && !line.startsWith("#"));
  return {
    name: clipText(name || slug, 80),
    description: description ? clipText(description, 400) : clipText(firstBodyLine?.replace(/^[-*]\s*/, "") ?? "", 220),
    body,
    disableModelInvocation: fields["disable-model-invocation"] === true,
  };
}

function loadSkill(
  bytes: Buffer,
  filePath: string,
  slug: string,
  scope: ProjectSkillScope,
  engineId?: string,
): LoadedSkillEntry {
  if (bytes.includes(0)) throw new Error("Skill content cannot contain NUL characters");
  const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const parsed = parseSkillMarkdown(content, slug);
  return {
    ...parsed,
    slug,
    scope,
    editable: scope === "project",
    ...(scope === "engine" && engineId ? { engineId } : {}),
    filePath,
    content,
    sha256Hex: sha256Hex(bytes),
    bodyPreview: clipText(parsed.body.replace(/^#+\s*/gm, "").replace(/\s+/g, " ").trim(), 260),
  };
}

async function scanSkillsDirectory(
  rootDir: string,
  scope: ProjectSkillScope,
  engineId?: string,
): Promise<LoadedSkillEntry[]> {
  const entries = await assertNoSymlinkPath(rootDir, { leaf: "directory" })
    .then(() => readdir(rootDir, { withFileTypes: true }))
    .catch(() => []);
  const out: LoadedSkillEntry[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (out.length >= MAX_DISCOVERED_SKILLS) break;
    if (!entry.isDirectory() || !SKILL_SLUG_PATTERN.test(entry.name)) continue;
    const filePath = path.resolve(rootDir, entry.name, "SKILL.md");
    try {
      const bytes = await readRegularFileBounded(filePath, MAX_SKILL_FILE_BYTES);
      out.push(loadSkill(bytes, filePath, entry.name, scope, engineId));
    } catch {
      // A malformed, oversized or linked file cannot override a valid skill in another scope.
    }
  }
  return out;
}

export function getProjectSkillsDir(workspaceDir: string): string {
  return path.join(workspaceDir, ".pressmake", "skills");
}

export async function listAvailableSkills(params: {
  studioSkillsDir?: string;
  engineSkillsDir?: string;
  engineId?: string;
  workspaceDir?: string;
}): Promise<LoadedSkillEntry[]> {
  const [studio, engine, project] = await Promise.all([
    params.studioSkillsDir ? scanSkillsDirectory(params.studioSkillsDir, "studio") : [],
    params.engineSkillsDir ? scanSkillsDirectory(params.engineSkillsDir, "engine", params.engineId) : [],
    params.workspaceDir ? scanSkillsDirectory(getProjectSkillsDir(params.workspaceDir), "project") : [],
  ]);
  const bySlug = new Map([...studio, ...engine, ...project].map((skill) => [skill.slug, skill]));
  const scopeRank: Record<ProjectSkillScope, number> = { project: 0, engine: 1, studio: 2 };
  return [...bySlug.values()]
    .sort((a, b) => scopeRank[a.scope] - scopeRank[b.scope] || a.slug.localeCompare(b.slug))
    .slice(0, MAX_DISCOVERED_SKILLS);
}

function skillSlug(raw: string): string {
  const slug = raw.trim().toLowerCase();
  if (!SKILL_SLUG_PATTERN.test(slug)) {
    throw new Error(`Invalid skill slug "${raw}" (use 2-48 lowercase letters, digits, or hyphens with at least one letter)`);
  }
  return slug;
}

function sameFile(a: BigIntStats, b?: BigIntStats): boolean {
  return Boolean(b && a.dev === b.dev && a.ino === b.ino);
}

function assertDirectoryIdentity(dir: string, identity: BigIntStats): void {
  const current = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
  if (!current?.isDirectory() || !sameFile(identity, current)) {
    throw new SandboxViolationError(`Skill directory changed during mutation: ${dir}`);
  }
}

interface SkillDirectory {
  canonicalPath: string;
  accessPath: string;
  verify(): void;
  removeIfEmpty(): void;
}

const NO_FOLLOW = fsConstants.O_NOFOLLOW ?? 0;

/** Pin each component on platforms with directory descriptors. Revalidate the canonical chain at each write. */
async function withSkillDirectory<T>(
  workspaceDir: string,
  slug: string,
  create: boolean,
  mutate: (dir: SkillDirectory) => Promise<T> | T,
): Promise<T | null> {
  const skillPath = path.join(getProjectSkillsDir(workspaceDir), slug);
  await assertNoSymlinkPath(skillPath, { leaf: "directory", allowMissing: true });
  const canonicalWorkspace = realpathSync(workspaceDir);
  const directories: Array<{ canonicalPath: string; accessPath: string; identity: BigIntStats; fd?: number }> = [];
  const verify = () => {
    assertNoSymlinkPathSync(workspaceDir, { leaf: "directory" });
    assertDirectoryIdentity(workspaceDir, directories[0]!.identity);
    for (const dir of directories) assertDirectoryIdentity(dir.canonicalPath, dir.identity);
  };
  const pin = (canonicalPath: string, accessPath: string, identity: BigIntStats) => {
    if (!identity.isDirectory()) throw new SandboxViolationError(`Expected skill directory: ${canonicalPath}`);
    // Windows cannot open directory descriptors through Node; verify canonical directory identities there.
    const fd = process.platform === "win32" ? undefined
      : openSync(accessPath, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | NO_FOLLOW);
    const anchoredPath = fd !== undefined && process.platform === "linux" && existsSync("/proc/self/fd")
      ? `/proc/self/fd/${fd}`
      : canonicalPath;
    directories.push({ canonicalPath, accessPath: anchoredPath, identity, ...(fd === undefined ? {} : { fd }) });
    if (fd !== undefined && !sameFile(identity, fstatSync(fd, { bigint: true }))) {
      throw new SandboxViolationError(`Skill directory changed while opening: ${canonicalPath}`);
    }
    verify();
  };
  try {
    assertNoSymlinkPathSync(workspaceDir, { leaf: "directory" });
    pin(canonicalWorkspace, canonicalWorkspace, lstatSync(workspaceDir, { bigint: true }));
    for (const name of [".pressmake", "skills", slug]) {
      const parent = directories.at(-1)!;
      const child = path.join(parent.accessPath, name);
      let identity = lstatSync(child, { bigint: true, throwIfNoEntry: false });
      if (!identity) {
        if (!create) return null;
        verify();
        try {
          mkdirSync(child);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        }
        identity = lstatSync(child, { bigint: true });
      }
      pin(path.join(parent.canonicalPath, name), child, identity);
    }
    const directory = directories.at(-1)!;
    return await mutate({
      canonicalPath: directory.canonicalPath,
      accessPath: directory.accessPath,
      verify,
      removeIfEmpty() {
        const parent = directories.at(-2)!;
        verify();
        try {
          rmdirSync(path.join(parent.accessPath, slug));
        } catch (err) {
          if (!["ENOTEMPTY", "EEXIST"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
        }
      },
    });
  } finally {
    for (const dir of directories.reverse()) {
      if (dir.fd !== undefined) closeSync(dir.fd);
    }
  }
}

function readSkillForMutation(file: string, verifyDirectory: () => void): {
  identity: BigIntStats;
  bytes?: Buffer;
} | null {
  verifyDirectory();
  const identity = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!identity) return null;
  if (!identity.isFile()) throw new SandboxViolationError(`Expected a regular skill file: ${file}`);
  const fd = openSync(file, fsConstants.O_RDONLY | NO_FOLLOW | (fsConstants.O_NONBLOCK ?? 0));
  try {
    verifyDirectory();
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || !sameFile(identity, opened) ||
        !sameFile(opened, lstatSync(file, { bigint: true, throwIfNoEntry: false }))) {
      throw new SandboxViolationError("Skill file changed while opening");
    }
    if (opened.size > MAX_SKILL_FILE_BYTES) return { identity };
    const buffer = Buffer.allocUnsafe(MAX_SKILL_FILE_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const read = readSync(fd, buffer, total, buffer.length - total, null);
      if (!read) break;
      total += read;
    }
    return { identity, ...(total <= MAX_SKILL_FILE_BYTES ? { bytes: buffer.subarray(0, total) } : {}) };
  } finally {
    closeSync(fd);
  }
}

function skillSaveConflict(slug: string): Error {
  return new Error(`Skill $${slug} changed on disk. Reload it before saving.`);
}

export async function saveProjectCustomSkill(
  workspaceDir: string,
  input: { slug: string; name?: string; description: string; body: string; expectedSha256Hex?: string | null },
): Promise<LoadedSkillEntry> {
  const slug = skillSlug(input.slug);
  const name = input.name?.trim() || slug;
  const description = input.description.trim();
  const body = input.body.replace(/\r\n/g, "\n").trim();
  if (!body) throw new Error("Skill markdown instructions cannot be empty");
  if (/[\u0000\uD800-\uDFFF]/u.test(name + description + body)) {
    throw new Error("Skill content must be valid UTF-8 text without NUL characters");
  }

  const saved = await withSkillDirectory(workspaceDir, slug, true, async (dir) => {
    const file = path.join(dir.accessPath, "SKILL.md");
    const canonicalFile = path.join(dir.canonicalPath, "SKILL.md");
    const current = readSkillForMutation(file, dir.verify);
    const currentDigest = current?.bytes ? sha256Hex(current.bytes) : undefined;
    const expected = input.expectedSha256Hex;
    if (expected === null ? current !== null : expected !== undefined && currentDigest !== expected.toLowerCase()) {
      throw skillSaveConflict(slug);
    }
    let existing: LoadedSkillEntry | undefined;
    if (current?.bytes) {
      try {
        existing = loadSkill(current.bytes, canonicalFile, slug, "project");
      } catch {
        // Allow an explicit save to replace malformed local Markdown.
      }
    }
    // An unchanged discoverable skill must round-trip at the byte limit, including YAML formatting.
    if (existing && existing.name === name && existing.description === description && existing.body === body) {
      return existing;
    }
    const markdown = Buffer.from([
      "---",
      `name: ${JSON.stringify(name)}`,
      `description: ${JSON.stringify(description)}`,
      ...(existing?.disableModelInvocation ? ["disable-model-invocation: true"] : []),
      "---",
      "",
      body,
      "",
    ].join("\n"));
    if (markdown.byteLength > MAX_SKILL_FILE_BYTES) {
      throw new Error(`Skill content exceeds the ${MAX_SKILL_FILE_BYTES}-byte limit including frontmatter`);
    }
    const result = loadSkill(markdown, canonicalFile, slug, "project");
    const temporary = path.join(dir.accessPath, `.SKILL.${randomUUID()}.tmp`);
    let tempIdentity: BigIntStats | undefined;
    try {
      dir.verify();
      const fd = openSync(temporary, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NO_FOLLOW, 0o644);
      try {
        tempIdentity = fstatSync(fd, { bigint: true });
        dir.verify();
        if (!sameFile(tempIdentity, lstatSync(temporary, { bigint: true, throwIfNoEntry: false }))) {
          throw new SandboxViolationError("Skill temporary file changed while opening");
        }
        writeFileSync(fd, markdown);
      } finally {
        closeSync(fd);
      }
      const beforePublish = () => {
        const latest = readSkillForMutation(file, dir.verify);
        const latestDigest = latest?.bytes ? sha256Hex(latest.bytes) : undefined;
        if (latest?.identity.ctimeNs !== current?.identity.ctimeNs ||
            latest?.identity.ino !== current?.identity.ino || latestDigest !== currentDigest) {
          throw skillSaveConflict(slug);
        }
        if (!sameFile(tempIdentity!, lstatSync(temporary, { bigint: true, throwIfNoEntry: false }))) {
          throw new SandboxViolationError("Skill temporary file changed before publication");
        }
        dir.verify();
      };
      if (expected === null) {
        beforePublish();
        try {
          linkSync(temporary, file);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "EEXIST") throw skillSaveConflict(slug);
          throw err;
        }
      } else {
        await renameWithWindowsRetry(temporary, file, undefined, beforePublish);
      }
      return result;
    } finally {
      if (tempIdentity) {
        try {
          // Linux descriptor paths can clean up the original directory even if it was renamed.
          if (dir.accessPath === dir.canonicalPath) dir.verify();
          if (sameFile(tempIdentity, lstatSync(temporary, { bigint: true, throwIfNoEntry: false }))) unlinkSync(temporary);
        } catch {
          // A replacement directory or file is never used for cleanup.
        }
      }
    }
  });
  return saved!;
}

export async function deleteProjectCustomSkill(workspaceDir: string, rawSlug: string): Promise<{ deleted: boolean; slug: string }> {
  const slug = skillSlug(rawSlug);
  const deleted = await withSkillDirectory(workspaceDir, slug, false, (dir) => {
    const file = path.join(dir.accessPath, "SKILL.md");
    const existing = readSkillForMutation(file, dir.verify);
    if (!existing) return false;
    dir.verify();
    if (!sameFile(existing.identity, lstatSync(file, { bigint: true, throwIfNoEntry: false }))) {
      throw new SandboxViolationError("Skill file changed before deletion");
    }
    unlinkSync(file);
    // Delete the managed skill, leaving any supporting files the creator put alongside it.
    dir.removeIfEmpty();
    return true;
  });
  return { deleted: deleted ?? false, slug };
}

export function formatInvokedSkillsPromptBlock(skills: readonly LoadedSkillEntry[]): string {
  if (skills.length === 0) return "";
  const sections: string[] = [
    "## Project Craft Skills",
    "Apply the following skills selected for this project and creator request.",
  ];
  let totalChars = sections.join("\n").length;
  for (const skill of skills) {
    const header = `\n### $${skill.slug} (${skill.name} · ${skill.scope})\n`;
    const remaining = MAX_INVOKED_SKILLS_PROMPT_CHARS - totalChars - header.length;
    if (remaining <= 120) break;
    const body = skill.body.length > remaining ? `${clipText(skill.body, remaining - 24)}\n...(truncated)` : skill.body;
    sections.push(header + body);
    totalChars += header.length + body.length;
  }
  return sections.join("\n").trim();
}

export function resolveInvokedSkills(
  prompt: string,
  skills: readonly LoadedSkillEntry[],
  project: ProjectMeta,
  opts?: { artDirectionHint?: string },
) {
  const bySlug = new Map(skills.map((skill) => [skill.slug, skill]));
  const explicitSkills = parseSkillMentions(prompt, [...bySlug.keys()]);
  const engineId = project.engineId;
  const selection = resolveArchetypeSkills({ prompt, skeletonId: project.skeletonId, explicitSkills,
    ...(project.archetypeId ? { archetypeId: project.archetypeId } : {}),
    ...(project.lookPreset ? { lookPreset: project.lookPreset } : {}),
    ...(engineId === "three-3d" || engineId === "godot-4" || engineId === "phaser-2d" ? { engineId: engineId as "three-3d" | "godot-4" | "phaser-2d" } : {}) });
  const route = selection.route;
  const archetypeBlock = findThreeRuntimeArchetype(route.archetypeId)
    ? `<pressmake-gameplay-archetype id="${route.archetypeId}">\n${route.directorHint}\n</pressmake-gameplay-archetype>`
    : "";
  const is3dProject =
    project.engineId === "three-3d" ||
    (project.engineId === "godot-4" &&
      (project.archetypeId === "custom-3d-runtime" ||
        project.archetypeId === "godot-puzzle-3d" ||
        project.skeletonId === "puzzle-room-3d" ||
        project.skeletonId === "forward-plus-3d" ||
        project.lookPreset === "godot-forward-plus" ||
        route.archetypeId.endsWith("3d") ||
        route.archetypeId === "custom-3d-runtime"));
  const worldTheme = project.worldTheme ?? project.sceneAuditPolicy?.worldTheme;
  const artDirectionHint = opts?.artDirectionHint?.trim() || undefined;
  const lookSpec = is3dProject
    ? project.engineId === "godot-4"
      ? getLookSpecForPreset("godot-forward-plus", {
          prompt,
          ...(worldTheme ? { worldTheme } : {}),
          ...(artDirectionHint ? { artDirectionHint } : {}),
        })
      : project.lookPreset
        ? getLookSpecForPreset(project.lookPreset, {
            prompt,
            ...(worldTheme ? { worldTheme } : {}),
            ...(artDirectionHint ? { artDirectionHint } : {}),
            ...(project.sceneAuditPolicy
              ? { artMedium: project.sceneAuditPolicy.artMedium ?? null }
              : {}),
            ...((project.lookPreset === "standard-pbr" || project.lookPreset === "pixel-diorama-3d") && project.sceneAuditPolicy?.lighting
              ? {
                  iblPreset: project.sceneAuditPolicy.lighting === "nocturnal"
                    ? "night-city"
                    : worldTheme === "coastal"
                      ? "golden-coast"
                      : "alpine-day",
                }
              : {}),
          })
        : resolveLookSpecForPrompt(prompt, project.engineId, artDirectionHint)
    : undefined;
  const effectiveSkillSlugs = [...selection.skillSlugs];
  if (
    project.engineId === "three-3d" &&
    lookSpec?.presetId === "pixel-diorama-3d" &&
    !effectiveSkillSlugs.includes("three-3d-creator")
  ) {
    const studioIdx = effectiveSkillSlugs.indexOf("game-studio");
    if (studioIdx >= 0) {
      effectiveSkillSlugs.splice(studioIdx + 1, 0, "three-3d-creator");
    } else {
      effectiveSkillSlugs.unshift("three-3d-creator");
    }
  }
  const invoked = effectiveSkillSlugs.flatMap(slug => {
    const skill = bySlug.get(slug);
    return skill && (!skill.disableModelInvocation || explicitSkills.includes(slug)) ? [skill] : [];
  });
  const lookSpecBlock = lookSpec ? formatLookSpecPromptBlock(lookSpec) : "";
  const fingerprints = invoked.map(({ slug, scope, sha256Hex }) => [slug, scope, sha256Hex]);
  if (archetypeBlock) fingerprints.push([archetypeBlock]);
  if (lookSpecBlock) fingerprints.push([lookSpecBlock]);
  return {
    block: [archetypeBlock, lookSpecBlock, formatInvokedSkillsPromptBlock(invoked)].filter(Boolean).join("\n\n"),
    fingerprint: sha256Hex(JSON.stringify(fingerprints)),
  };
}
