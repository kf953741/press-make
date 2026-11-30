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
