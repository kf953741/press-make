import type {
  ArtDirection,
  AudioPresetId,
  PlayableAdBudgetTier,
  ProjectSkillSummary,
  Prop3DPresetId,
} from "@pressmake/protocol";

export interface SfxPresetDescriptor {
  id: AudioPresetId;
  labelZh: string;
  defaultDurationSec: number;
  defaultFrequencyHz: number;
  defaultFileName: string;
  isBgm?: boolean;
}

export const SFX_STUDIO_PRESETS: readonly SfxPresetDescriptor[] = [
  { id: "jump", labelZh: "跳跃", defaultDurationSec: 0.22, defaultFrequencyHz: 440, defaultFileName: "sfx_jump.wav" },
  { id: "coin", labelZh: "金币/拾取", defaultDurationSec: 0.22, defaultFrequencyHz: 520, defaultFileName: "sfx_coin.wav" },
  { id: "laser", labelZh: "激光/射击", defaultDurationSec: 0.2, defaultFrequencyHz: 680, defaultFileName: "sfx_laser.wav" },
  { id: "hit", labelZh: "受击/碰撞", defaultDurationSec: 0.24, defaultFrequencyHz: 260, defaultFileName: "sfx_hit.wav" },
  { id: "explosion", labelZh: "爆炸", defaultDurationSec: 0.55, defaultFrequencyHz: 180, defaultFileName: "sfx_explosion.wav" },
  { id: "click", labelZh: "按钮点击", defaultDurationSec: 0.08, defaultFrequencyHz: 780, defaultFileName: "sfx_click.wav" },
  { id: "powerup", labelZh: "升级/强化", defaultDurationSec: 0.38, defaultFrequencyHz: 440, defaultFileName: "sfx_powerup.wav" },
  { id: "win", labelZh: "通关/胜利", defaultDurationSec: 0.65, defaultFrequencyHz: 523, defaultFileName: "sfx_win.wav" },
  { id: "bgm_chiptune", labelZh: "复古芯片 BGM", defaultDurationSec: 4.0, defaultFrequencyHz: 440, defaultFileName: "bgm_chiptune.wav", isBgm: true },
  { id: "bgm_ambient", labelZh: "氛围环境 BGM", defaultDurationSec: 4.0, defaultFrequencyHz: 330, defaultFileName: "bgm_ambient.wav", isBgm: true },
] as const;

export interface McpSetupSnippets {
  serverName: string;
  command: string;
  requiresCliInstall: boolean;
  args: string[];
  claudeCliCommand: string;
  codexCliCommand: string;
  mcpJson: string;
}

function quoteShellArg(arg: string, platform: string): string {
  if (platform === "win32") return `'${arg.replace(/'/g, "''")}'`;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * Generates copy-ready Claude Code, Codex CLI, and generic `mcp.json` configurations
 * for Press Make's zero-daemon local stdio MCP server (`pressmake mcp`).
 */
export function buildMcpSetupSnippets(params: {
  workspaceDir: string | null;
  mcpCliPath?: string | null;
  platform?: string;
}): McpSetupSnippets {
  const platform = params.platform ?? "darwin";
  const exampleWorkspace = platform === "win32" ? "C:\\path\\to\\your-pressmake-project" : "/path/to/your-pressmake-project";
  const ws = params.workspaceDir || exampleWorkspace;
  const cliPath = params.mcpCliPath?.trim() || "";
  const command = cliPath ? "node" : "pressmake";
  const args = cliPath ? [cliPath, "mcp", "--workspace", ws] : ["mcp", "--workspace", ws];
  const serverName = "pressmake-studio";
  const cmdPart = [command, ...args].map((a) => quoteShellArg(a, platform)).join(" ");

  const claudeCliCommand = `claude mcp add --transport stdio ${serverName} -- ${cmdPart}`;
  const codexCliCommand = `codex mcp add ${serverName} -- ${cmdPart}`;
  const mcpJson = JSON.stringify(
    {
      mcpServers: {
        [serverName]: {
          command,
          args,
        },
      },
    },
    null,
    2,
  );

  return {
    serverName,
    command,
    requiresCliInstall: !cliPath,
    args,
    claudeCliCommand,
    codexCliCommand,
    mcpJson,
  };
}

export interface SkillTriggerMatch {
  start: number;
  end: number;
  query: string;
}

const SKILL_TRIGGER_BOUNDARY = /[\s(（【「『,，、;；:：]/;

/**
 * Finds an active `$skill` mention token immediately preceding the caret in the composer.
 * Returns null if `$` is embedded inside a word (e.g. `foo$bar`) or followed by invalid characters.
 */
export function findActiveSkillTrigger(text: string, cursorPos: number): SkillTriggerMatch | null {
  if (cursorPos < 1 || cursorPos > text.length) return null;
  const before = text.slice(0, cursorPos);
  const dollarIdx = before.lastIndexOf("$");
  if (dollarIdx < 0) return null;
  if (dollarIdx > 0 && !SKILL_TRIGGER_BOUNDARY.test(before[dollarIdx - 1]!)) {
    return null;
  }
  const query = before.slice(dollarIdx + 1);
  const suffix = /^[a-z0-9-]*/i.exec(text.slice(cursorPos))![0];
  const token = query + suffix;
  if (token && (!/^[a-z0-9][a-z0-9-]{0,47}$/i.test(token) || /^\d+$/.test(token))) return null;
  return { start: dollarIdx, end: cursorPos + suffix.length, query: query.toLowerCase() };
}

export function isComposerImeActive(ev: { isComposing?: boolean; keyCode?: number; imeComposingState: boolean }): boolean {
  return Boolean(ev.imeComposingState || ev.isComposing || ev.keyCode === 229);
}

export function createSkillMentionBlurGate(isFocused: () => boolean, close: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  return {
    cancel,
    schedule() {
      cancel();
      timer = setTimeout(() => {
        timer = undefined;
        if (!isFocused()) close();
      }, 120);
    },
  };
}

export function filterSkillsForQuery(
  skills: readonly ProjectSkillSummary[],
  query: string,
): ProjectSkillSummary[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...skills];
  return skills
    .filter(
      (s) =>
        s.slug.toLowerCase().includes(q) ||
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q),
    )
    .sort((a, b) => {
      const aPrefix = a.slug.toLowerCase().startsWith(q) ? 0 : 1;
      const bPrefix = b.slug.toLowerCase().startsWith(q) ? 0 : 1;
      return aPrefix - bPrefix || a.slug.localeCompare(b.slug);
    });
}

export function applySkillCompletion(
  text: string,
  trigger: { start: number; end: number },
  slug: string,
): { nextText: string; nextCursor: number } {
  const prefix = text.slice(0, trigger.start);
  const suffix = text.slice(trigger.end);
  const needsTrailingSpace = suffix.length === 0 || !/^\s/.test(suffix);
  const insert = `$${slug}${needsTrailingSpace ? " " : ""}`;
  return {
    nextText: `${prefix}${insert}${suffix}`,
    nextCursor: prefix.length + insert.length + (needsTrailingSpace ? 0 : 1),
  };
}

export function parseHexPaletteInput(raw: string): { colors: string[]; invalid: string[]; excessCount: number } {
  const tokens = raw
    .split(/[\s,，;；]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  const colors: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const tok of tokens) {
    const normalized = tok.startsWith("#") ? tok.toUpperCase() : `#${tok.toUpperCase()}`;
    if (!/^#[0-9A-F]{6}$/.test(normalized)) {
      invalid.push(tok);
      continue;
    }
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    if (colors.length < 8) colors.push(normalized);
  }
  return { colors, invalid, excessCount: seen.size - colors.length };
}

export interface ProjectSkillDraft {
  projectSessionId: string;
  loadedSlug: string | null;
  slug: string;
  name: string;
  description: string;
  body: string;
  /** A null digest means the draft may only create a new project skill. */
  expectedSha256Hex?: string | null;
}

export function skillDraftKey(projectSessionId: string, slug: string | null): string {
  return `${projectSessionId}:${slug ?? ""}`;
}

export function resolveSkillDraft(
  drafts: ReadonlyMap<string, ProjectSkillDraft>,
  projectSessionId: string,
  loadedSlug: string | null,
  skill?: ProjectSkillSummary,
): ProjectSkillDraft | null {
  const cached = drafts.get(skillDraftKey(projectSessionId, loadedSlug));
  if (cached) return cached;
  if (loadedSlug === null) {
    return { projectSessionId, loadedSlug, slug: "", name: "", description: "", body: "# 技能要点\n- ", expectedSha256Hex: null };
  }
  if (!skill || skill.slug !== loadedSlug) return null;
  return {
    projectSessionId,
    loadedSlug,
    slug: skill.slug,
    name: skill.name,
    description: skill.description,
    body: skill.body ?? skill.bodyPreview ?? "",
    ...(skill.editable && skill.sha256Hex ? { expectedSha256Hex: skill.sha256Hex } : {}),
  };
}

export function canWriteSkillDraft(
  draft: ProjectSkillDraft | null,
  projectSessionId: string | undefined,
  projectSwitching: boolean,
): draft is ProjectSkillDraft {
  return Boolean(draft && !projectSwitching && draft.projectSessionId === projectSessionId &&
    draft.expectedSha256Hex !== undefined && (draft.loadedSlug === null || draft.slug === draft.loadedSlug));
}

export interface ArtBibleDraft {
  projectSessionId: string;
  revision: number | null;
  casVersion: number;
  artDirection: ArtDirection | null;
  waitingForCasVersion?: number;
}

export function refreshArtBibleDraft(current: ArtBibleDraft | null, latest: ArtBibleDraft | null): ArtBibleDraft | null {
  if (current && latest?.projectSessionId === current.projectSessionId) {
    if (current.waitingForCasVersion !== undefined) {
      if (latest.casVersion < current.waitingForCasVersion) return current;
    } else if (latest.revision === current.revision && latest.casVersion === current.casVersion) {
      return current;
    }
  }
  return latest;
}

export interface Prop3DPresetDescriptor {
  id: Prop3DPresetId;
  labelZh: string;
  defaultPrimaryHex: string;
  defaultAccentHex: string;
  defaultFileName: string;
}

export const PROP_3D_STUDIO_PRESETS: readonly Prop3DPresetDescriptor[] = [
  { id: "crate", labelZh: "补给木箱", defaultPrimaryHex: "#B47B46", defaultAccentHex: "#475569", defaultFileName: "prop_crate.glb" },
  { id: "crystal", labelZh: "能量水晶", defaultPrimaryHex: "#38BDF8", defaultAccentHex: "#A855F7", defaultFileName: "prop_crystal.glb" },
  { id: "tree", labelZh: "低模松树", defaultPrimaryHex: "#22C55E", defaultAccentHex: "#78350F", defaultFileName: "prop_tree.glb" },
  { id: "spaceship", labelZh: "星际战机", defaultPrimaryHex: "#E2E8F0", defaultAccentHex: "#38BDF8", defaultFileName: "prop_spaceship.glb" },
  { id: "tower", labelZh: "防御哨塔", defaultPrimaryHex: "#64748B", defaultAccentHex: "#FBBF24", defaultFileName: "prop_tower.glb" },
  { id: "coin", labelZh: "星耀金币", defaultPrimaryHex: "#FBBF24", defaultAccentHex: "#FEF08A", defaultFileName: "prop_coin.glb" },
] as const;

export function formatPlayableAdBudgetBadge(
  htmlBytes: number,
  gzipBytes: number,
  tier: PlayableAdBudgetTier,
): { labelZh: string; status: "ok" | "warn" | "over"; detailZh: string } {
  const formatSize = (bytes: number) => bytes < 1024 * 1024
    ? `${(bytes / 1024).toFixed(1)} KiB`
    : `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  const detailZh = `原始 HTML ${formatSize(htmlBytes)} · gzip 估算 ${formatSize(gzipBytes)}`;
  if (tier === "ad_ready_2mb") {
    return { labelZh: "gzip 估算 ≤ 2 MiB", status: "ok", detailZh };
  }
  if (tier === "ad_ready_5mb") {
    return { labelZh: "gzip 估算介于 2–5 MiB", status: "warn", detailZh };
  }
  return { labelZh: "gzip 估算 > 5 MiB", status: "over", detailZh };
}

export function validatePlayableCtaUrlInput(raw: string): { ok: true; url?: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true };
  if (trimmed.length > 512) return { ok: false, error: "CTA 链接不能超过 512 字符" };
  try {
    const parsed = new URL(trimmed);
    if (!/^https?:\/\/[^/\\\s?#]/i.test(trimmed)) {
      return { ok: false, error: "CTA 链接仅支持 http:// 或 https:// 协议" };
    }
    return { ok: true, url: parsed.toString() };
  } catch {
    return { ok: false, error: "请输入合法的 http:// 或 https:// 商店跳转链接" };
  }
}

export function parseAvoidListInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，\n;；]+/)) {
    const clean = part.trim().slice(0, 80).replace(/[\uD800-\uDBFF]$/, "");
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 12) break;
  }
  return out;
}

export type AssetsWorkshopCategory = "all" | "visual" | "audio" | "model3d" | "library";

export function resolveDefaultAssetsCategory(engineId: string | null | undefined): AssetsWorkshopCategory {
  return engineId === "three-3d" ? "model3d" : "visual";
}

export function slugifyAssetBaseName(raw: string, fallback = "asset"): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned || fallback;
}

export function buildUniqueMediaAssetPath(params: {
  dir: string;
  baseName: string;
  ext: string;
  existingPaths?: ReadonlySet<string> | readonly string[];
  shortId?: string;
}): string {
  const cleanDir = params.dir.replace(/^\/+|\/+$/g, "");
  const cleanExt = params.ext.replace(/^\.+/, "").toLowerCase() || "bin";
  const slug = slugifyAssetBaseName(params.baseName, "asset");
  const existing = new Set<string>();
  if (params.existingPaths) {
    for (const p of params.existingPaths) {
      existing.add(p.replace(/^\.?\//, "").toLowerCase());
    }
  }
  const makeId = (attempt: number): string => {
    if (attempt === 0 && params.shortId && /^[a-z0-9]{3,12}$/i.test(params.shortId)) {
      return params.shortId.toLowerCase();
    }
    const rand = Math.random().toString(36).slice(2, 6);
    const ts = Date.now().toString(36).slice(-2);
    return (attempt === 0 ? rand : `${rand}${ts}`).slice(0, 6) || String(attempt + 1);
  };
  for (let attempt = 0; attempt < 24; attempt++) {
    const candidate = `${cleanDir}/${slug}-${makeId(attempt)}.${cleanExt}`;
    if (!existing.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  return `${cleanDir}/${slug}-${Date.now().toString(36)}.${cleanExt}`;
}

export interface AudioGenerationSettings {
  prompt: string;
  durationSec: number;
  loop: boolean;
  providerId?: string;
  model?: string;
}

export interface PersistedMediaTask {
  operationId: string;
  kind: "model3d" | "sfx" | "music";
  label: string;
  status: "pending" | "ready" | "completed" | "failed";
  detail?: string;
  outputPath?: string;
  assetProfile?: string;
  progressPct?: number;
  providerLabel?: string;
  audioSettings?: AudioGenerationSettings;
  createdAt: number;
  updatedAt: number;
}

export interface MediaTaskStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const MEDIA_TASK_QUEUE_PREFIX = "pressmake.mediaTaskQueue.";
const MAX_PERSISTED_MEDIA_TASKS = 12;

export function mediaTaskQueueStorageKey(projectId: string): string {
  return `${MEDIA_TASK_QUEUE_PREFIX}${projectId}`;
}

function parseAudioGenerationSettings(raw: unknown): AudioGenerationSettings | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const settings = raw as Partial<AudioGenerationSettings>;
  if (typeof settings.prompt !== "string" || !settings.prompt.trim() || settings.prompt.length > 2000 ||
      typeof settings.durationSec !== "number" || !Number.isFinite(settings.durationSec) ||
      settings.durationSec < 0.5 || settings.durationSec > 180 || typeof settings.loop !== "boolean") return undefined;
  return {
    prompt: settings.prompt, durationSec: settings.durationSec, loop: settings.loop,
    ...(typeof settings.providerId === "string" && settings.providerId.length <= 64 ? { providerId: settings.providerId } : {}),
    ...(typeof settings.model === "string" && settings.model.length <= 160 ? { model: settings.model } : {}),
  };
}

export function readMediaTaskQueue(
  storage: MediaTaskStorageLike | null | undefined,
  projectId: string,
): PersistedMediaTask[] {
  if (!storage || !projectId) return [];
  try {
    const raw = storage.getItem(mediaTaskQueueStorageKey(projectId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: PersistedMediaTask[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const kind = rec.kind;
      const status = rec.status;
      if (
        typeof rec.operationId === "string" &&
        rec.operationId.trim().length > 0 &&
        (kind === "model3d" || kind === "sfx" || kind === "music") &&
        (status === "pending" || status === "ready" || status === "completed" || status === "failed")
      ) {
        const audioSettings = kind !== "model3d" ? parseAudioGenerationSettings(rec.audioSettings) : undefined;
        out.push({
          operationId: rec.operationId.trim(),
          kind,
          label:
            typeof rec.label === "string" && rec.label.trim()
              ? rec.label.trim().slice(0, 80)
              : rec.operationId.trim().slice(0, 16),
          status,
          ...(audioSettings ? { audioSettings } : {}),
          ...(typeof rec.detail === "string" && rec.detail.trim()
            ? { detail: rec.detail.trim().slice(0, 160) }
            : {}),
          ...(typeof rec.outputPath === "string" && rec.outputPath.trim()
            ? { outputPath: rec.outputPath.trim().slice(0, 260) }
            : {}),
          ...(typeof rec.assetProfile === "string" && rec.assetProfile.trim()
            ? { assetProfile: rec.assetProfile.trim() }
            : {}),
          ...(typeof rec.progressPct === "number" && Number.isFinite(rec.progressPct)
            ? { progressPct: Math.max(0, Math.min(100, Math.round(rec.progressPct))) }
            : {}),
          ...(typeof rec.providerLabel === "string" && rec.providerLabel.trim()
            ? { providerLabel: rec.providerLabel.trim().slice(0, 48) }
            : {}),
          createdAt:
            typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt)
              ? rec.createdAt
              : Date.now(),
          updatedAt:
            typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt)
              ? rec.updatedAt
              : Date.now(),
        });
      }
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_PERSISTED_MEDIA_TASKS);
  } catch {
    return [];
  }
}

export function writeMediaTaskQueue(
  storage: MediaTaskStorageLike | null | undefined,
  projectId: string,
  tasks: readonly PersistedMediaTask[],
): void {
  if (!storage || !projectId) return;
  try {
    const trimmed = [...tasks]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_PERSISTED_MEDIA_TASKS);
    storage.setItem(mediaTaskQueueStorageKey(projectId), JSON.stringify(trimmed));
  } catch {
    // Ignore restricted storage errors.
  }
}

export function upsertMediaTask(
  tasks: readonly PersistedMediaTask[],
  entry: Omit<PersistedMediaTask, "createdAt" | "updatedAt"> & {
    createdAt?: number;
    updatedAt?: number;
  },
): PersistedMediaTask[] {
  const now = entry.updatedAt ?? Date.now();
  const existing = tasks.find(
    (t) => t.operationId === entry.operationId && t.kind === entry.kind,
  );
  const nextDetail =
    entry.detail !== undefined ? entry.detail.trim().slice(0, 160) : existing?.detail;
  const nextOutputPath =
    entry.outputPath !== undefined ? entry.outputPath.trim().slice(0, 260) : existing?.outputPath;
  const nextProfile =
    entry.assetProfile !== undefined ? entry.assetProfile.trim() : existing?.assetProfile;
  const nextProgress =
    entry.progressPct !== undefined && Number.isFinite(entry.progressPct)
      ? Math.max(0, Math.min(100, Math.round(entry.progressPct)))
      : existing?.progressPct;
  const nextProvider =
    entry.providerLabel !== undefined ? entry.providerLabel.trim().slice(0, 48) : existing?.providerLabel;
  const audioSettings = entry.audioSettings ?? existing?.audioSettings;
  const merged: PersistedMediaTask = {
    operationId: entry.operationId,
    kind: entry.kind,
    label: entry.label.trim().slice(0, 80) || existing?.label || entry.operationId.slice(0, 16),
    status: entry.status,
    ...(nextDetail ? { detail: nextDetail } : {}),
    ...(nextOutputPath ? { outputPath: nextOutputPath } : {}),
    ...(nextProfile ? { assetProfile: nextProfile } : {}),
    ...(nextProgress !== undefined ? { progressPct: nextProgress } : {}),
    ...(nextProvider ? { providerLabel: nextProvider } : {}),
    ...(audioSettings ? { audioSettings } : {}),
    createdAt: existing?.createdAt ?? entry.createdAt ?? now,
    updatedAt: now,
  };
  const rest = tasks.filter(
    (t) => !(t.operationId === entry.operationId && t.kind === entry.kind),
  );
  return [merged, ...rest]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_PERSISTED_MEDIA_TASKS);
}

export function removeMediaTask(
  tasks: readonly PersistedMediaTask[],
  operationId: string,
  kind: PersistedMediaTask["kind"],
): PersistedMediaTask[] {
  return tasks.filter((t) => !(t.operationId === operationId && t.kind === kind));
}

const PROCEDURAL_3D_PRESET_IDS = new Set<string>(PROP_3D_STUDIO_PRESETS.map((p) => p.id));

export function isProceduralStudio3dPath(relPath: string): boolean {
  const base = (relPath.split("/").pop() ?? relPath).replace(/\.glb$/i, "").toLowerCase();
  if (base.startsWith("prop_")) {
    return PROCEDURAL_3D_PRESET_IDS.has(base.slice(5));
  }
  const dashIdx = base.indexOf("-");
  if (dashIdx > 0) {
    const prefix = base.slice(0, dashIdx);
    const suffix = base.slice(dashIdx + 1);
    if (PROCEDURAL_3D_PRESET_IDS.has(prefix) && /^[a-z0-9]{3,10}$/i.test(suffix)) {
      return true;
    }
  }
  return PROCEDURAL_3D_PRESET_IDS.has(base);
}

export function formatStudio3dDisplayName(relPath: string, friendlyLabel?: string | null): string {
  const label = friendlyLabel?.trim();
  if (label) return label;
  const base = (relPath.split("/").pop() ?? relPath).replace(/\.glb$/i, "").trim();
  if (!base) return "3D 模型";
  const lower = base.toLowerCase();
  for (const preset of PROP_3D_STUDIO_PRESETS) {
    if (lower === `prop_${preset.id}` || lower === preset.id || lower.startsWith(`${preset.id}-`)) {
      return preset.labelZh;
    }
  }
  return base.replace(/[_]+/g, " ").trim() || base;
}

export function extractMediaTaskProgressPct(
  detail?: string | null,
  progressPct?: number | null,
): number | null {
  if (typeof progressPct === "number" && Number.isFinite(progressPct)) {
    return Math.max(0, Math.min(100, Math.round(progressPct)));
  }
  if (!detail) return null;
  const match = /(\d{1,3})\s*%/.exec(detail);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? Math.max(0, Math.min(100, Math.round(parsed))) : null;
}

export function appendPromptToComposerDraft(
  existing: string,
  instruction: string,
  dedupeToken?: string | null,
): string {
  const cleanInstruction = instruction.trim();
  if (!cleanInstruction) return existing;
  const trimmedExisting = existing.trim();
  if (!trimmedExisting) return cleanInstruction;
  const token = dedupeToken?.trim();
  if (token && existing.includes(token)) return existing;
  return `${existing.replace(/\s+$/, "")}\n${cleanInstruction}`;
}

export function buildEquip3dModelPrompt(params: {
  relPath?: string | null;
  label?: string | null;
  promptHint?: string | null;
  operationId?: string | null;
}): string {
  const relPath = params.relPath?.trim();
  const label = params.label?.trim();
  if (relPath) {
    const display = label ? `「${label}」（\`${relPath}\`）` : `\`${relPath}\``;
    return `请将 3D 模型 ${display} 放入当前游戏中，自动调整合适的缩放比例、朝向、光照与碰撞体积，保持现有玩法流畅。`;
  }
  const hint = params.promptHint?.trim();
  const opPart = params.operationId?.trim() ? `（任务 ${params.operationId.trim()}）` : "";
  return `请将刚生成的 3D 模型${hint ? `「${hint}」` : ""}${opPart}保存到 assets/models/ 并放入当前游戏中，自动调整合适的尺寸、朝向与光照。`;
}

export function buildAudioToChatPrompt(params: {
  relPath?: string | null;
  label?: string | null;
}): string {
  const relPath = params.relPath?.trim();
  if (relPath) {
    return `请将音频 ${relPath} 绑定到游戏对应事件`;
  }
  const label = params.label?.trim();
  return label
    ? `请将音频「${label}」保存到 assets/audio/ 并绑定到游戏对应事件`
    : "请将当前音频保存到 assets/audio/ 并绑定到游戏对应事件";
}

export function formatAudioStudioDisplayName(relPath: string, friendlyLabel?: string | null): string {
  const label = friendlyLabel?.trim();
  if (label) return label;
  const base = (relPath.split("/").pop() ?? relPath).replace(/\.(wav|mp3|ogg|m4a|webm)$/i, "").trim();
  if (!base) return "音频素材";
  const lower = base.toLowerCase();
  for (const preset of SFX_STUDIO_PRESETS) {
    if (lower === `sfx_${preset.id}` || lower === preset.id || lower.startsWith(`${preset.id}-`)) {
      return preset.labelZh;
    }
  }
  return base.replace(/[_]+/g, " ").trim() || base;
}

export function decodeBase64DataUrlToArrayBuffer(dataUrl: string): ArrayBuffer | null {
  const commaIdx = dataUrl.indexOf(",");
  if (commaIdx < 0) return null;
  const header = dataUrl.slice(0, commaIdx);
  if (!/;base64$/i.test(header)) return null;
  const b64 = dataUrl.slice(commaIdx + 1).replace(/\s+/g, "");
  if (!b64) return null;
  try {
    const binary = globalThis.atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes.buffer;
  } catch {
    return null;
  }
}

export function computeWaveformPeaks(
  channelData: Float32Array | readonly number[],
  barCount = 80,
): number[] {
  const count = Math.max(8, Math.min(240, Math.round(barCount)));
  const len = channelData.length;
  if (len === 0) return Array.from({ length: count }, () => 0.1);
  const raw = new Float64Array(count);
  let maxPeak = 0;
  const step = len / count;
  for (let i = 0; i < count; i++) {
    const start = Math.floor(i * step);
    const end = Math.max(start + 1, Math.min(len, Math.floor((i + 1) * step)));
    let peak = 0;
    let sumSq = 0;
    const span = end - start;
    const stride = span > 512 ? Math.floor(span / 256) : 1;
    let sampled = 0;
    for (let j = start; j < end; j += stride) {
      const v = Math.abs(channelData[j] ?? 0);
      if (v > peak) peak = v;
      sumSq += v * v;
      sampled++;
    }
    const rms = sampled > 0 ? Math.sqrt(sumSq / sampled) : 0;
    const combined = peak * 0.65 + rms * 0.35;
    raw[i] = combined;
    if (combined > maxPeak) maxPeak = combined;
  }
  if (maxPeak <= 1e-5) {
    return Array.from({ length: count }, () => 0.1);
  }
  const out: number[] = new Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = Math.max(0.08, Math.min(1, raw[i]! / maxPeak));
  }
  return out;
}

export function formatWaveformTimecode(sec: number, totalDurationSec?: number): string {
  const safe = Number.isFinite(sec) && sec > 0 ? sec : 0;
  const useDeciseconds = totalDurationSec !== undefined && Number.isFinite(totalDurationSec) && totalDurationSec > 0 && totalDurationSec < 10;
  if (useDeciseconds) {
    const whole = Math.floor(safe);
    const tenths = Math.floor((safe - whole) * 10);
    return `0:${String(whole).padStart(2, "0")}.${tenths}`;
  }
  const totalSec = Math.floor(safe);
  const mins = Math.floor(totalSec / 60);
  const rem = totalSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}
