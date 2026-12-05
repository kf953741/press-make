import type { AcpQuotaGroup } from "@pressmake/protocol";
import { resolveAcpExecSpec } from "../discovery.js";
import type { AcpAgentProfile, AcpLaunchContext } from "../types.js";

function asRecord(val: unknown): Record<string, unknown> | undefined {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

function parseAntigravityUsageJson(raw: string): AcpQuotaGroup[] | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  const root = asRecord(parsed);
  const command = asRecord(root?.command);
  const data = asRecord(command?.data);
  const rawGroups = Array.isArray(data?.groups) ? data.groups : [];
  const groups: AcpQuotaGroup[] = [];
  for (const rawGroup of rawGroups) {
    const g = asRecord(rawGroup);
    if (!g || typeof g.name !== "string" || !g.name.trim()) continue;
    const rawBuckets = Array.isArray(g.buckets) ? g.buckets : [];
    const buckets: AcpQuotaGroup["buckets"] = [];
    for (const rawBucket of rawBuckets) {
      const b = asRecord(rawBucket);
      if (
        !b ||
        typeof b.id !== "string" ||
        typeof b.name !== "string" ||
        typeof b.window !== "string" ||
        typeof b.remaining_fraction !== "number" ||
        !Number.isFinite(b.remaining_fraction)
      ) {
        continue;
      }
      const resetTime =
        typeof b.reset_time === "string" && b.reset_time && !b.reset_time.startsWith("1970-01-01")
          ? b.reset_time
          : undefined;
      buckets.push({
        id: b.id,
        name: b.name,
        window: b.window,
        remainingFraction: Math.max(0, Math.min(1, b.remaining_fraction)),
        ...(resetTime ? { resetTime } : {}),
      });
    }
    if (buckets.length > 0) {
      groups.push({ name: g.name.trim(), buckets });
    }
  }
  return groups.length > 0 ? groups : undefined;
}

export const ANTIGRAVITY_ACP_PROFILE: AcpAgentProfile = {
  id: "antigravity",
  displayName: "Antigravity CLI",
  providerId: "antigravity-cli",
  description: "本机 Google Antigravity CLI（ACP v1 · 复用已登录订阅，支持 Gemini 与第三方模型）",
  binaries: ["agy", "antigravity"],
  commonDirs: {
    darwin: ["~/.local/bin", "~/.antigravity/bin", "/opt/homebrew/bin", "/usr/local/bin"],
    linux: ["~/.local/bin", "~/.antigravity/bin", "/usr/local/bin"],
    win32: ["~/.local/bin", "~/.antigravity/bin"],
  },
  versionArgs: ["--version"],
  helpArgs: ["acp", "--help"],
  loginCommand: "agy acp --login",
  installUrl: "https://antigravity.google/download",
  extraEnvAllowlist: [],
  supportsCrossCwdFork: true,

  buildLaunchArgs(ctx: AcpLaunchContext): string[] {
    const args: string[] = [
      "acp",
      // Required for `mcpCapabilities.http: true` so Press Make's loopback Streamable HTTP MCP bridge binds directly.
      "--process-per-session",
      // Prevent user's global/workspace hooks, MCPs, plugins, and loose allow rules from leaking into Press Make runs
      // while preserving cached OS-keyring Google OAuth sign-in.
      "--include-default-customizations=false",
      "--gemini-dir",
      ctx.isolatedConfigDir,
    ];
    if (ctx.logFilePath) {
      args.push("--log-file", ctx.logFilePath);
    }
    if (ctx.purpose === "execute" && ctx.sandbox) {
      args.push("--sandbox");
    }
    for (const dir of ctx.addDirs ?? []) {
      if (dir.trim()) {
        args.push("--add-dir", dir);
      }
    }
    return args;
  },

  checkCompatibility(version, helpOutput) {
    if (!/--process-per-session\b/.test(helpOutput)) {
      return {
        compatible: false,
        diagnostic: `本机 Antigravity CLI${version ? ` (${version})` : ""} 不支持 \`agy acp --process-per-session\`，请运行 \`agy update\` 升级到最新版后重新检测。`,
      };
    }
    if (!/--gemini-dir\b/.test(helpOutput)) {
      return {
        compatible: false,
        diagnostic: `本机 Antigravity CLI${version ? ` (${version})` : ""} 缺少 \`--gemini-dir\` 隔离参数，请升级到最新版后重新检测。`,
      };
    }
    return { compatible: true };
  },

  buildSessionMeta(params) {
    if (!params.systemPrompt?.trim()) return undefined;
    return {
      antigravity: {
        systemPrompt: {
          append: params.systemPrompt.trim(),
        },
      },
    };
  },

  extractTierName(sessionResult) {
    const meta = asRecord(sessionResult._meta);
    const agy = asRecord(meta?.antigravity);
    const tier = asRecord(agy?.tier);
    return typeof tier?.name === "string" && tier.name.trim() ? tier.name.trim() : null;
  },

  async probeQuotas(binaryPath, env, execFn, platform) {
    try {
      const spec = await resolveAcpExecSpec(binaryPath, ["usage", "--json"], platform);
      const { stdout } = await execFn(spec.command, spec.args, {
        env,
        timeout: 8_000,
        windowsHide: true,
      });
      return parseAntigravityUsageJson(stdout);
    } catch {
      return undefined;
    }
  },
};
