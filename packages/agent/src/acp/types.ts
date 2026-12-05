import type { AcpPermissionMode, AcpQuotaGroup } from "@pressmake/protocol";

export interface AcpSpawnSpec {
  command: string;
  argsPrefix?: readonly string[];
}

export interface AcpChoiceValue {
  value: string;
  name: string;
}

export interface AcpChoice {
  configId?: string;
  current?: string;
  values: AcpChoiceValue[];
}

export interface AcpChoices {
  model?: AcpChoice;
  thought?: AcpChoice;
  mode?: AcpChoice;
}

export interface AcpCapabilities {
  protocolVersion: number;
  loadSession: boolean;
  canResume: boolean;
  canFork: boolean;
  canClose: boolean;
  canDelete: boolean;
  supportsAdditionalDirectories: boolean;
  supportsHttpMcp: boolean;
  supportsImages: boolean;
  supportsEmbeddedContext: boolean;
  supportsAntigravitySystemPromptAppend: boolean;
  agentName?: string;
  agentVersion?: string;
  authMethods: Array<{ id: string; name: string; description?: string }>;
  raw: Record<string, unknown>;
}

export interface AcpLaunchContext {
  purpose: "probe" | "execute" | "plan" | "text";
  permissionMode: AcpPermissionMode;
  sandbox: boolean;
  isolatedConfigDir: string;
  logFilePath?: string;
  addDirs?: readonly string[];
}

export interface AcpCompatibilityResult {
  compatible: boolean;
  diagnostic?: string;
}

export interface AcpAgentProfile {
  /** Stable ACP agent identifier, e.g. `"antigravity"`, `"opencode"`, `"deepseek-harness"`, `"kimi"`. */
  readonly id: string;
  /** Human-readable display name shown in Settings and switcher. */
  readonly displayName: string;
  /** Built-in provider catalog ID (LLM-only), e.g. `"antigravity-cli"`. */
  readonly providerId: string;
  /** Short Chinese/English description for Settings & Provider catalog. */
  readonly description: string;
  /** Executable names checked in order on PATH and common directories. */
  readonly binaries: readonly string[];
  /** Additional platform-specific install directories checked outside PATH (`~` = os.homedir()). */
  readonly commonDirs?: Partial<Record<NodeJS.Platform, readonly string[]>>;
  readonly versionArgs: readonly string[];
  /** Optional `--help` args used to verify required subcommand flags (e.g. `["acp", "--help"]`). */
  readonly helpArgs?: readonly string[];
  readonly loginCommand: string;
  readonly installUrl: string;
  /** Additional environment variable names allowed through the strict positive env allowlist. */
  readonly extraEnvAllowlist?: readonly string[];
  /** Whether cross-directory `session/fork` has been empirically verified for this agent. */
  readonly supportsCrossCwdFork: boolean;
  /** Build CLI launch args for probe or turn runs. */
  buildLaunchArgs(ctx: AcpLaunchContext): Promise<string[]> | string[];
  /** Optional capability/version check over `--version` and `--help` output. */
  checkCompatibility?(version: string | null, helpOutput: string): AcpCompatibilityResult;
  /** Optional vendor `_meta` attached to `session/new` / `session/fork`. */
  buildSessionMeta?(params: {
    systemPrompt?: string;
    isForkOrResume?: boolean;
  }): Record<string, unknown> | undefined;
  /** Optional account tier label extracted from `session/new` response. */
  extractTierName?(sessionResult: Record<string, unknown>): string | null;
  /** Optional quota probe (e.g. `agy usage --json`), never blocks core discovery on failure. */
  probeQuotas?(
    binaryPath: string,
    env: Record<string, string>,
    execFn: (
      file: string,
      args: readonly string[],
      options: { env: Record<string, string>; timeout: number; windowsHide: boolean },
    ) => Promise<{ stdout: string; stderr: string }>,
    platform: NodeJS.Platform,
  ): Promise<AcpQuotaGroup[] | undefined>;
}
