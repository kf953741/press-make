import type { AcpAgentProfile } from "../types.js";
import { ANTIGRAVITY_ACP_PROFILE } from "./antigravity.js";

export { ANTIGRAVITY_ACP_PROFILE } from "./antigravity.js";

/**
 * Registry of built-in ACP v1 agent profiles.
 * Adding OpenCode (`opencode acp`), DeepSeek Harness (`dsh acp`), Kimi Code (`kimi acp`),
 * Gemini CLI (`gemini --acp`), etc. requires only registering a profile entry here.
 */
export const BUILTIN_ACP_AGENT_PROFILES: readonly AcpAgentProfile[] = [
  ANTIGRAVITY_ACP_PROFILE,
] as const;

const PROFILE_BY_ID = new Map<string, AcpAgentProfile>(
  BUILTIN_ACP_AGENT_PROFILES.map((profile) => [profile.id, profile]),
);

const PROFILE_BY_PROVIDER_ID = new Map<string, AcpAgentProfile>(
  BUILTIN_ACP_AGENT_PROFILES.map((profile) => [profile.providerId, profile]),
);

export function getAcpAgentProfile(agentId: string): AcpAgentProfile | undefined {
  return PROFILE_BY_ID.get(agentId.trim());
}

export function getAcpAgentProfileByProviderId(providerId: string): AcpAgentProfile | undefined {
  return PROFILE_BY_PROVIDER_ID.get(providerId.trim());
}

export function listAcpAgentProfiles(): readonly AcpAgentProfile[] {
  return BUILTIN_ACP_AGENT_PROFILES;
}

export function isBuiltinAcpProviderId(providerId: string): boolean {
  return PROFILE_BY_PROVIDER_ID.has(providerId.trim());
}
