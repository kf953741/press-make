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
  assertSafeRelativePosixPath,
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
import { resolvePromptToolSurface, type PromptToolSurface } from "./prompt-budget.js";
import {
  SandboxViolationError,
  assertNoSymlinkPath,
  assertNoSymlinkPathSync,
  readRegularFileBounded,
  renameWithWindowsRetry,
} from "./sandbox.js";

export { MAX_SKILL_FILE_BYTES };
export const MAX_DISCOVERED_SKILLS = 64;
/** Total prompt budget for invoked skill bodies plus attached on-demand references. */
export const MAX_INVOKED_SKILLS_PROMPT_CHARS = 48_000;
/** Every invoked skill keeps at least this many body characters, even when many skills compete. */
export const MIN_INVOKED_SKILL_SHARE_CHARS = 1_200;
export const MAX_SKILL_REFERENCES = 8;
export const MAX_ATTACHED_REFERENCES_PER_SKILL = 2;
/** References at or below this length inline directly; larger references emit a concise non-truncated Reference Index. */
export const INLINE_SMALL_REFERENCE_MAX_CHARS = 1_200;

export type SkillReferenceRenderMode = "index" | "inline";
export type SkillTurnKind = "create" | "edit" | "repair";

/** An on-demand topic reference stored next to a skill as `<slug>/references/<name>.md`. */
export interface SkillReferenceEntry {
  /** File stem, e.g. `driving-presets`. */
  slug: string;
  name: string;
  description: string;
  /** Lower-cased keywords that auto-attach this reference when they appear in the prompt or route. */
  triggers: string[];
  filePath: string;
  body: string;
  sha256Hex: string;
}

export interface LoadedSkillEntry extends ProjectSkillSummary, CodingSkill {
  filePath: string;
  content: string;
  body: string;
  sha256Hex: string;
  references?: SkillReferenceEntry[];
}

export type SkillDiagnosticCode = "oversized" | "parse_error" | "unreadable" | "discovery_limit" | "reference_skipped";

/** Structured warning for a skill (or skill reference) that could not be discovered. */
export interface SkillDiagnostic {
  code: SkillDiagnosticCode;
  slug: string;
  scope: ProjectSkillScope;
  filePath: string;
  message: string;
}

function describeSkillError(err: unknown): { code: SkillDiagnosticCode; message: string } {
  const message = err instanceof Error ? err.message : String(err);
  if (/exceeds read limit/i.test(message)) {
    return { code: "oversized", message: `Skill file exceeds the ${MAX_SKILL_FILE_BYTES}-byte limit; split long topics into references/*.md` };
  }
  if (err instanceof SandboxViolationError) return { code: "unreadable", message };
  return { code: "parse_error", message };
}

function isMissingFileError(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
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

function parseReferenceMarkdown(raw: string, slug: string) {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  let fields: Record<string, unknown> = {};
  let body = lines.join("\n").trim();
  if (lines[0] === "---") {
    const closeIndex = lines.indexOf("---", 1);
    if (closeIndex === -1) throw new Error("Reference frontmatter is missing its closing delimiter");
    const doc = parseDocument(lines.slice(1, closeIndex).join("\n"), { schema: "core" });
    if (doc.errors.length) throw doc.errors[0];
    const parsed: unknown = doc.toJS({ maxAliasCount: 0 });
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) fields = parsed as Record<string, unknown>;
    body = lines.slice(closeIndex + 1).join("\n").trim();
  }
  if (!body) throw new Error("Reference markdown cannot be empty");
  const triggers = Array.isArray(fields.triggers)
    ? fields.triggers.flatMap((t) => (typeof t === "string" || typeof t === "number") && String(t).trim()
      ? [clipText(String(t).trim().toLowerCase(), 48)] : []).slice(0, 64)
    : [];
  return {
    name: clipText(typeof fields.name === "string" && fields.name.trim() ? fields.name.trim() : slug, 80),
    description: clipText(typeof fields.description === "string" ? fields.description.trim() : "", 300),
    triggers: [...new Set([slug, ...triggers])],
    body,
  };
}

async function loadSkillReferences(
  skillDir: string,
  slug: string,
  scope: ProjectSkillScope,
  diagnostics?: SkillDiagnostic[],
): Promise<SkillReferenceEntry[]> {
  const refDir = path.join(skillDir, "references");
  const entries = await assertNoSymlinkPath(refDir, { leaf: "directory" })
    .then(() => readdir(refDir, { withFileTypes: true }))
    .catch(() => []);
  const out: SkillReferenceEntry[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !/^[a-z0-9][a-z0-9-]{0,47}\.md$/.test(entry.name)) continue;
    const filePath = path.join(refDir, entry.name);
    if (out.length >= MAX_SKILL_REFERENCES) {
      diagnostics?.push({ code: "reference_skipped", slug, scope, filePath, message: `More than ${MAX_SKILL_REFERENCES} references; extra files ignored` });
      break;
    }
    try {
      assertSafeRelativePosixPath(entry.name);
      const bytes = await readRegularFileBounded(filePath, MAX_SKILL_FILE_BYTES);
      if (bytes.includes(0)) throw new Error("Reference content cannot contain NUL characters");
      const refSlug = entry.name.slice(0, -3);
      const parsed = parseReferenceMarkdown(new TextDecoder("utf-8", { fatal: true }).decode(bytes), refSlug);
      out.push({ slug: refSlug, filePath, sha256Hex: sha256Hex(bytes), ...parsed });
    } catch (err) {
      const { message } = describeSkillError(err);
      diagnostics?.push({ code: "reference_skipped", slug, scope, filePath, message });
    }
  }
  return out;
}

async function scanSkillsDirectory(
  rootDir: string,
  scope: ProjectSkillScope,
  engineId?: string,
  diagnostics?: SkillDiagnostic[],
): Promise<LoadedSkillEntry[]> {
  const entries = await assertNoSymlinkPath(rootDir, { leaf: "directory" })
    .then(() => readdir(rootDir, { withFileTypes: true }))
    .catch(() => []);
  const out: LoadedSkillEntry[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || !SKILL_SLUG_PATTERN.test(entry.name)) continue;
    const filePath = path.resolve(rootDir, entry.name, "SKILL.md");
    if (out.length >= MAX_DISCOVERED_SKILLS) {
      diagnostics?.push({ code: "discovery_limit", slug: entry.name, scope, filePath, message: `Only the first ${MAX_DISCOVERED_SKILLS} skills per scope are discovered` });
      break;
    }
    try {
      const bytes = await readRegularFileBounded(filePath, MAX_SKILL_FILE_BYTES);
      const skill = loadSkill(bytes, filePath, entry.name, scope, engineId);
      const references = await loadSkillReferences(path.dirname(filePath), entry.name, scope, diagnostics);
      out.push(references.length ? { ...skill, references } : skill);
    } catch (err) {
      // A malformed, oversized or linked file cannot override a valid skill in another scope.
      if (isMissingFileError(err)) continue;
      diagnostics?.push({ slug: entry.name, scope, filePath, ...describeSkillError(err) });
    }
  }
  return out;
}

export function getProjectSkillsDir(workspaceDir: string): string {
  return path.join(workspaceDir, ".pressmake", "skills");
}

export interface ListAvailableSkillsParams {
  studioSkillsDir?: string;
  engineSkillsDir?: string;
  engineId?: string;
  workspaceDir?: string;
}

/** Discovers skills and reports every skill or reference that was skipped (oversized, malformed, linked). */
export async function listAvailableSkillsWithDiagnostics(params: ListAvailableSkillsParams): Promise<{
  skills: LoadedSkillEntry[];
  diagnostics: SkillDiagnostic[];
}> {
  const diagnostics: SkillDiagnostic[] = [];
  const [studio, engine, project] = await Promise.all([
    params.studioSkillsDir ? scanSkillsDirectory(params.studioSkillsDir, "studio", undefined, diagnostics) : [],
    params.engineSkillsDir ? scanSkillsDirectory(params.engineSkillsDir, "engine", params.engineId, diagnostics) : [],
    params.workspaceDir ? scanSkillsDirectory(getProjectSkillsDir(params.workspaceDir), "project", undefined, diagnostics) : [],
  ]);
  const bySlug = new Map([...studio, ...engine, ...project].map((skill) => [skill.slug, skill]));
  const scopeRank: Record<ProjectSkillScope, number> = { project: 0, engine: 1, studio: 2 };
  const skills = [...bySlug.values()]
    .sort((a, b) => scopeRank[a.scope] - scopeRank[b.scope] || a.slug.localeCompare(b.slug))
    .slice(0, MAX_DISCOVERED_SKILLS);
  const scopeOrder: Record<ProjectSkillScope, number> = { studio: 0, engine: 1, project: 2 };
  diagnostics.sort((a, b) => scopeOrder[a.scope] - scopeOrder[b.scope] || a.slug.localeCompare(b.slug) || a.filePath.localeCompare(b.filePath));
  return { skills, diagnostics };
}

export async function listAvailableSkills(params: ListAvailableSkillsParams): Promise<LoadedSkillEntry[]> {
  return (await listAvailableSkillsWithDiagnostics(params)).skills;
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

export interface InvokedSkillInclusionMeta {
  slug: string;
  scope: ProjectSkillScope;
  includedChars: number;
  fullChars: number;
  truncated: boolean;
  dropped: boolean;
  indexed?: boolean;
  attachedReferences: string[];
}

export interface FormattedInvokedSkillsPrompt {
  block: string;
  totalChars: number;
  maxChars: number;
  truncated: boolean;
  droppedSlugs: string[];
  truncatedSlugs: string[];
  indexedSlugs: string[];
  skills: InvokedSkillInclusionMeta[];
  attachedReferences: Array<{
    skillSlug: string;
    refSlug: string;
    sha256Hex: string;
    truncated: boolean;
    mode?: "indexed" | "inline";
  }>;
}

export interface FormatInvokedSkillsOptions {
  maxChars?: number;
  matchText?: string;
  maxReferencesPerSkill?: number;
  referenceMode?: SkillReferenceRenderMode;
  indexedSkillSlugs?: ReadonlySet<string>;
  stagedSkillsRoot?: string;
}

export interface ResolveInvokedSkillsOptions {
  artDirectionHint?: string;
  creatorPrompt?: string;
  toolSurface?: PromptToolSurface;
  turnKind?: SkillTurnKind;
  referenceMode?: SkillReferenceRenderMode;
  stagedSkillsRoot?: string;
}

const GENERIC_MATCH_TOKENS = new Set(["custom-3d-runtime", "custom-2d-runtime", "blank"]);

const OPTIONAL_EDIT_SKILL_DOMAIN_PATTERNS: Readonly<Record<string, RegExp>> = {
  "3d-asset-pipeline":
    /\b(?:3d|glb|gltf|model|mesh|rig|rigging|bone|skeleton|socket|animation|anim|clip|avatar|character|hero|humanoid|vehicle|kart|car|prop|blender|blend|texture|pbr|material|lighting|shadow|shader|art[- ]?kit|voxa|asset|manifest)\b|模型|骨骼|绑定|动画|角色|载具|材质|贴图|光照|阴影|美术|资产/i,
  "sprite-2d-pipeline":
    /\b(?:sprite|spritesheet|tileset|tilemap|pixel|texture|image|png|background|backdrop|icon|portrait|poster|art|normal[- ]?map|pbr|light2d|frame|animation|anim|asset|manifest)\b|精灵|贴图|像素|图片|图像|背景|图标|海报|美术|动画|素材/i,
  "game-ui-frontend":
    /\b(?:ui|hud|menu|title|button|cta|overlay|modal|dialog|panel|card|cards|upgrade|shop|reward|badge|relic|blessing|plaque|layout|mobile|portrait|landscape|touch|gesture|thumb|joystick|d-?pad|control|controls|nine[- ]?slice|9-?slice|skin|font|text|label|score\s*(?:bar|board|display)|health\s*bar|hp\s*bar|viewport|safe[- ]?area|responsive|css|dom)\b|界面|按钮|菜单|标题|触控|手势|摇杆|手机|竖屏|横屏|血条|布局|弹窗|面板|卡牌|强化|商店|奖励|徽章|结算|对话框|字体|控件|皮肤/i,
  "visual-juice-vfx":
    /\b(?:vfx|fx|particle|particles|juice|shake|camera\s*shake|hit[- ]?stop|flash|trail|ribbon|slash|spark|explosion|smoke|bloom|glow|shader|post[- ]?process|audio|sfx|bgm|sound|music|feedback|feel|impact|squash|stretch|dust|ripple|caustic|water|flame|fire|laser|beam)\b|特效|粒子|打击感|震屏|顿帧|闪白|拖尾|刀光|火花|爆炸|烟雾|光效|后处理|音效|音乐|配乐|手感|反馈|水花|火焰/i,
  "game-playtest-qa":
    /\b(?:playtest|qa|test|verify|verification|probe|experienceprobe|regression|screenshot|capture|audit|smoke|console\s*error|page\s*error|telemetry|snapshot|hook|fps|performance|perf|frame\s*rate|self[- ]?test|play_session|playtest_candidate)\b|测试|验测|验收|截图|审计|性能|帧率|回归|报错|探针/i,
};

function extractReferenceSections(body: string, maxSections = 10): string[] {
  const headings: string[] = [];
  for (const rawLine of body.split("\n")) {
    const match = /^##\s+(.+)$/.exec(rawLine.trim());
    if (!match) continue;
    const title = match[1]!.replace(/\s+/g, " ").trim();
    if (title) headings.push(title);
    if (headings.length >= maxSections) break;
  }
  return headings;
}

function formatStagedPath(relativePath: string, stagedSkillsRoot?: string): string {
  return stagedSkillsRoot ? path.join(stagedSkillsRoot, relativePath) : relativePath;
}

function renderIndexedSkillBody(skill: LoadedSkillEntry, stagedPath: string): string {
  const summary = skill.description || skill.bodyPreview || skill.name;
  return `Read full skill (staged path): \`${stagedPath}\` (${skill.body.length} chars full).\n${summary}`;
}

function renderReferenceIndexBody(ref: SkillReferenceEntry, stagedPath: string): string {
  const firstNonHeading = ref.body
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith("#"));
  const summary = ref.description || clipText(firstNonHeading?.replace(/^[-*]\s*/, "") ?? ref.name, 220);
  const sections = clipText(extractReferenceSections(ref.body).join(" | "), 400);
  return [
    `Read full reference (staged path): \`${stagedPath}\` (${ref.body.length} chars full).`,
    `Summary: ${summary}`,
    sections ? `Sections: ${sections}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function resolveIndexedSkillSlugsForTurn(
  invoked: readonly LoadedSkillEntry[],
  prompt: string,
  explicitSkills: readonly string[],
  turnKind: SkillTurnKind,
): Set<string> {
  const indexed = new Set<string>();
  if (turnKind === "create") return indexed;
  const explicitSet = new Set(explicitSkills);
  for (const skill of invoked) {
    if (explicitSet.has(skill.slug)) continue;
    if (skill.scope === "project") continue;
    const domainPattern = OPTIONAL_EDIT_SKILL_DOMAIN_PATTERNS[skill.slug];
    if (!domainPattern) continue;
    if (!domainPattern.test(prompt)) {
      indexed.add(skill.slug);
    }
  }
  return indexed;
}

function allocateFairQuotas(lengths: readonly number[], budget: number): number[] {
  const n = lengths.length;
  const quotas = new Array<number>(n).fill(0);
  if (n === 0 || budget <= 0) return quotas;
  const order = lengths.map((len, idx) => ({ len, idx })).sort((a, b) => a.len - b.len || a.idx - b.idx);
  let remainingBudget = budget;
  let remainingCount = n;
  for (let i = 0; i < n; i++) {
    const item = order[i]!;
    const share = Math.floor(remainingBudget / remainingCount);
    if (item.len <= share) {
      quotas[item.idx] = item.len;
      remainingBudget -= item.len;
      remainingCount -= 1;
    } else {
      const rem = remainingBudget % remainingCount;
      for (let j = i; j < n; j++) {
        const rest = order[j]!;
        quotas[rest.idx] = share + (j - i < rem ? 1 : 0);
      }
      break;
    }
  }
  return quotas;
}

function renderAllocatedBody(fullBody: string, quota: number, slug: string, stagedPath?: string): {
  text: string;
  truncated: boolean;
  keptChars: number;
} {
  if (quota >= fullBody.length) {
    return { text: fullBody, truncated: false, keptChars: fullBody.length };
  }
  const pointer = stagedPath ? ` Read the full text at staged path \`${stagedPath}\`.` : "";
  const formatNotice = (kept: number) => `\n...(truncated: kept ${kept}/${fullBody.length} chars for $${slug})${pointer}`;
  const worstNoticeLen = formatNotice(quota).length;
  if (quota <= worstNoticeLen + 16) {
    if (quota >= 24) {
      const kept = Math.max(1, quota - 15);
      const clipped = clipText(fullBody, kept);
      return { text: `${clipped}\n...(truncated)`, truncated: true, keptChars: clipped.length };
    }
    const clipped = clipText(fullBody, Math.max(0, quota));
    return { text: clipped, truncated: true, keptChars: clipped.length };
  }
  const clipped = clipText(fullBody, Math.max(1, quota - worstNoticeLen));
  return {
    text: `${clipped}${formatNotice(clipped.length)}`,
    truncated: true,
    keptChars: clipped.length,
  };
}

function matchesReferenceTrigger(matchText: string, trigger: string): boolean {
  const normalized = trigger.trim().toLowerCase();
  if (!normalized) return false;
  if (/^[a-z0-9]+(?:[ -][a-z0-9]+)*$/.test(normalized)) {
    return new RegExp(`\\b${normalized}\\b`, "i").test(matchText);
  }
  return matchText.includes(normalized);
}

function selectMatchingReferences(
  skills: readonly LoadedSkillEntry[],
  options?: FormatInvokedSkillsOptions,
): Array<{ skillIndex: number; skillSlug: string; ref: SkillReferenceEntry }> {
  const matchText = options?.matchText?.toLowerCase();
  const maxPerSkill = options?.maxReferencesPerSkill ?? MAX_ATTACHED_REFERENCES_PER_SKILL;
  if (!matchText?.trim() || maxPerSkill <= 0) return [];
  const picked: Array<{ skillIndex: number; skillSlug: string; ref: SkillReferenceEntry }> = [];
  for (let skillIndex = 0; skillIndex < skills.length; skillIndex++) {
    const skill = skills[skillIndex]!;
    if (!skill.references?.length) continue;
    const scored = skill.references
      .map((ref) => ({
        ref,
        score: ref.triggers.reduce((sum, trigger) => sum + (matchesReferenceTrigger(matchText, trigger) ? 1 : 0), 0),
      }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.ref.slug.localeCompare(b.ref.slug))
      .slice(0, maxPerSkill);
    for (const entry of scored) {
      picked.push({ skillIndex, skillSlug: skill.slug, ref: entry.ref });
    }
  }
  return picked;
}

/**
 * Formats invoked skills using max-min fair quota allocation across all selected skills so long
 * earlier skills can never starve or drop later skills. Large matched `references/*.md` entries
 * render as concise Reference Index pointers relative to the adapter's staged skills root.
 */
export function formatInvokedSkillsPromptResult(
  skills: readonly LoadedSkillEntry[],
  options?: FormatInvokedSkillsOptions,
): FormattedInvokedSkillsPrompt {
  return renderInvokedSkillsPrompt(skills, selectMatchingReferences(skills, options), options);
}

function renderInvokedSkillsPrompt(
  skills: readonly LoadedSkillEntry[],
  matchedReferences: ReturnType<typeof selectMatchingReferences>,
  options?: FormatInvokedSkillsOptions,
): FormattedInvokedSkillsPrompt {
  const requestedMax = options?.maxChars ?? MAX_INVOKED_SKILLS_PROMPT_CHARS;
  const maxChars = Number.isFinite(requestedMax) ? Math.max(0, Math.floor(requestedMax)) : MAX_INVOKED_SKILLS_PROMPT_CHARS;
  if (skills.length === 0) {
    return {
      block: "",
      totalChars: 0,
      maxChars,
      truncated: false,
      droppedSlugs: [],
      truncatedSlugs: [],
      indexedSlugs: [],
      skills: [],
      attachedReferences: [],
    };
  }

  const sections: string[] = [
    "## Project Craft Skills",
    "Apply the following skills selected for this project and creator request.",
  ];
  const preambleLen = sections.join("\n").length;
  const isIndexedSkill = skills.map((skill) => Boolean(options?.indexedSkillSlugs?.has(skill.slug)));
  const skillPaths = skills.map((skill) => formatStagedPath(`${skill.slug}/SKILL.md`, options?.stagedSkillsRoot));
  const skillBodies = skills.map((skill, idx) =>
    isIndexedSkill[idx] ? renderIndexedSkillBody(skill, skillPaths[idx]!) : skill.body,
  );
  const headers = skills.map(
    (skill, idx) => `\n### $${skill.slug} (${skill.name} · ${skill.scope}${isIndexedSkill[idx] ? " · indexed" : ""})\n`,
  );
  const fixedOverhead = preambleLen + headers.reduce((sum, header) => sum + 1 + header.length, 0);

  const metaBySkill: InvokedSkillInclusionMeta[] = skills.map((skill, idx) => ({
    slug: skill.slug,
    scope: skill.scope,
    includedChars: 0,
    fullChars: skill.body.length,
    truncated: false,
    dropped: false,
    ...(isIndexedSkill[idx] ? { indexed: true } : {}),
    attachedReferences: [],
  }));
  const droppedSlugs: string[] = [];
  const truncatedSlugs: string[] = [];
  const indexedSlugs: string[] = [];
  const attachedReferences: FormattedInvokedSkillsPrompt["attachedReferences"] = [];
  const appendSkill = (index: number, quota: number): number => {
    const meta = metaBySkill[index]!;
    const body = skillBodies[index]!;
    if (quota < 0 || (meta.indexed && quota < body.length)) {
      meta.dropped = true;
      droppedSlugs.push(meta.slug);
      return 0;
    }
    const rendered = renderAllocatedBody(body, quota, meta.slug, skillPaths[index]!);
    const section = headers[index]! + rendered.text;
    sections.push(section);
    meta.includedChars = rendered.keptChars;
    meta.truncated = rendered.truncated;
    if (meta.indexed) indexedSlugs.push(meta.slug);
    if (rendered.truncated) truncatedSlugs.push(meta.slug);
    return 1 + section.length;
  };

  if (preambleLen > maxChars) {
    sections.length = 0;
    for (let i = 0; i < skills.length; i++) appendSkill(i, -1);
  } else if (fixedOverhead >= maxChars) {
    let used = preambleLen;
    for (let i = 0; i < skills.length; i++) {
      const remaining = maxChars - used - 1 - headers[i]!.length;
      used += appendSkill(i, remaining >= 24 ? remaining : -1);
    }
  } else {
    const coreBudget = maxChars - fixedOverhead;
    const quotas = allocateFairQuotas(skillBodies.map((body) => body.length), coreBudget);
    const refInsertions = new Map<number, string[]>();

    const allCoreUntruncated = quotas.every((quota, idx) => quota >= skillBodies[idx]!.length);
    if (allCoreUntruncated && matchedReferences.length > 0) {
      const prepared = matchedReferences.map((item) => {
        const relativePath = `${item.skillSlug}/references/${item.ref.slug}.md`;
        const stagedPath = formatStagedPath(relativePath, options?.stagedSkillsRoot);
        const indexed = options?.referenceMode === "index" ||
          (options?.referenceMode !== "inline" && item.ref.body.length > INLINE_SMALL_REFERENCE_MAX_CHARS);
        const header = `\n#### Reference${indexed ? " Index" : ""}: $${relativePath} (${item.ref.name})\n`;
        const body = indexed ? renderReferenceIndexBody(item.ref, stagedPath) : item.ref.body;
        return { item, indexed, header, body, stagedPath };
      });
      const usedByCore = fixedOverhead + quotas.reduce((sum, quota) => sum + quota, 0);
      const refOverhead = prepared.reduce((sum, entry) => sum + 1 + entry.header.length, 0);
      const refQuotas = allocateFairQuotas(
        prepared.map((entry) => entry.body.length),
        maxChars - usedByCore - refOverhead,
      );
      for (const [i, entry] of prepared.entries()) {
        const quota = refQuotas[i]!;
        if (quota < entry.body.length && (entry.indexed || quota < 120)) continue;
        const { skillIndex, skillSlug, ref } = entry.item;
        const rendered = renderAllocatedBody(entry.body, quota, `${skillSlug}/${ref.slug}`, entry.stagedPath);
        const bucket = refInsertions.get(skillIndex) ?? [];
        bucket.push(entry.header + rendered.text);
        refInsertions.set(skillIndex, bucket);
        metaBySkill[skillIndex]!.attachedReferences.push(ref.slug);
        attachedReferences.push({
          skillSlug,
          refSlug: ref.slug,
          sha256Hex: ref.sha256Hex,
          truncated: rendered.truncated,
          mode: entry.indexed ? "indexed" : "inline",
        });
      }
    }

    for (let i = 0; i < skills.length; i++) {
      appendSkill(i, quotas[i]!);
      for (const refSection of refInsertions.get(i) ?? []) sections.push(refSection);
    }
  }

  const block = sections.join("\n").trim();
  const anyReferenceTruncated = attachedReferences.some((ref) => ref.truncated);
  return {
    block,
    totalChars: block.length,
    maxChars,
    truncated:
      truncatedSlugs.length > 0 ||
      droppedSlugs.length > 0 ||
      anyReferenceTruncated ||
      attachedReferences.length < matchedReferences.length,
    droppedSlugs,
    truncatedSlugs,
    indexedSlugs,
    skills: metaBySkill,
    attachedReferences,
  };
}

export function formatInvokedSkillsPromptBlock(
  skills: readonly LoadedSkillEntry[],
  options?: FormatInvokedSkillsOptions,
): string {
  return formatInvokedSkillsPromptResult(skills, options).block;
}

export function resolveInvokedSkills(
  prompt: string,
  skills: readonly LoadedSkillEntry[],
  project: ProjectMeta,
  opts?: ResolveInvokedSkillsOptions,
) {
  const bySlug = new Map(skills.map((skill) => [skill.slug, skill]));
  const explicitSkills = parseSkillMentions(opts?.creatorPrompt ?? prompt, [...bySlug.keys()]);
  const engineId = project.engineId;
  const selection = resolveArchetypeSkills({
    prompt: project.preparedOriginal ? (project.archetypeId === "custom-3d-runtime" ? "3D" : "") : prompt,
    skeletonId: project.skeletonId, explicitSkills,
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
              ? {
                  artMedium: project.sceneAuditPolicy.artMedium ?? null,
                  lighting: project.sceneAuditPolicy.lighting,
                }
              : {}),
          })
        : resolveLookSpecForPrompt(prompt, project.engineId, artDirectionHint)
    : undefined;
  const effectiveSkillSlugs = [...selection.skillSlugs];
  if (bySlug.has("game-ui-frontend") && !effectiveSkillSlugs.includes("game-ui-frontend")) {
    const qaIdx = effectiveSkillSlugs.indexOf("game-playtest-qa");
    if (qaIdx >= 0) {
      effectiveSkillSlugs.splice(qaIdx, 0, "game-ui-frontend");
    } else {
      effectiveSkillSlugs.push("game-ui-frontend");
    }
  }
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
  const toolSurface = resolvePromptToolSurface(opts?.toolSurface);
  const lookSpecBlock = lookSpec ? formatLookSpecPromptBlock(lookSpec, toolSurface) : "";
  const nonGenericToken = (value?: string): string | undefined => {
    const trimmed = value?.trim();
    if (!trimmed || GENERIC_MATCH_TOKENS.has(trimmed.toLowerCase())) return undefined;
    return trimmed;
  };
  const matchText = [
    prompt,
    nonGenericToken(project.archetypeId),
    nonGenericToken(project.skeletonId),
    project.lookPreset,
    project.worldTheme,
    nonGenericToken(route.archetypeId),
    artDirectionHint,
  ].filter(Boolean).join(" ");
  const context = [archetypeBlock, lookSpecBlock].filter(Boolean).join("\n\n");
  const turnKind: SkillTurnKind = opts?.turnKind ?? "create";
  const indexedSkillSlugs = resolveIndexedSkillSlugsForTurn(invoked, prompt, explicitSkills, turnKind);
  const formatOptions: FormatInvokedSkillsOptions = {
    matchText,
    maxChars: MAX_INVOKED_SKILLS_PROMPT_CHARS - (context ? context.length + 2 : 0),
    ...(indexedSkillSlugs.size > 0 ? { indexedSkillSlugs } : {}),
    ...(opts?.referenceMode ? { referenceMode: opts.referenceMode } : {}),
    ...(opts?.stagedSkillsRoot ? { stagedSkillsRoot: opts.stagedSkillsRoot } : {}),
  };
  const matchedReferences = selectMatchingReferences(invoked, formatOptions);
  const formattedSkills = renderInvokedSkillsPrompt(invoked, matchedReferences, formatOptions);
  const fingerprints = invoked.map(({ slug, scope, sha256Hex }) => [slug, scope, sha256Hex]);
  // A plan binds the selected content even when a particular prompt cannot fit its index.
  for (const { skillSlug, ref } of matchedReferences) {
    fingerprints.push([`ref:${skillSlug}/${ref.slug}`, ref.sha256Hex]);
  }
  if (archetypeBlock) fingerprints.push([archetypeBlock]);
  if (lookSpec) fingerprints.push([toolSurface === "unified" ? lookSpecBlock : formatLookSpecPromptBlock(lookSpec)]);
  return {
    block: [context, formattedSkills.block].filter(Boolean).join("\n\n"),
    fingerprint: sha256Hex(JSON.stringify(fingerprints)),
    promptMeta: formattedSkills,
  };
}
