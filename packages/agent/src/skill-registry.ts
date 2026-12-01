import { readFile } from "node:fs/promises";
import { AssetProvenanceSchema } from "@pressmake/protocol";
import { listRegisteredHostToolNames } from "./host-tools.js";
export { resolveArchetypeSkills, type SkillSelectionResult } from "@pressmake/protocol";

export const VALID_PROVENANCE_SOURCES = AssetProvenanceSchema.shape.source.options;
export const REGISTERED_PRESSMAKE_TOOLS = listRegisteredHostToolNames();

/**
 * Audits a SKILL.md markdown file for drifted enum values (e.g., `"library"` instead of `"library-cc0"`)
 * and unknown `pressmake_*` tool identifiers.
 */
export async function auditSkillMarkdownConsistency(absSkillPath: string): Promise<{
  file: string;
  issues: string[];
}> {
  const raw = await readFile(absSkillPath, "utf8");
  const issues: string[] = [];

  const sources = new Set<string>();
  for (const match of raw.matchAll(/["'`]?\bsource["'`]?\s*[:=]\s*["'`]([\w-]+)["'`]/gi)) sources.add(match[1]!);
  for (const line of raw.split("\n").filter(line => /provenance\.source/i.test(line))) {
    const list = line.match(/["'][\w-]+["'](?:\s*\|\s*["'][\w-]+["'])+/g) ?? [];
    for (const group of list) for (const value of group.matchAll(/["']([\w-]+)["']/g)) sources.add(value[1]!);
  }
  for (const value of sources) {
    if (!AssetProvenanceSchema.shape.source.safeParse(value).success) issues.push("Unknown provenance source: " + value);
  }

  // Verify every referenced pressmake_* tool exists in the authoritative registry
  const toolRefs = raw.match(/\bpressmake_[a-z0-9_]+\b/g) ?? [];
  const validSet = new Set<string>(REGISTERED_PRESSMAKE_TOOLS);
  for (const ref of new Set(toolRefs)) {
    if (!validSet.has(ref)) {
      issues.push(`Unknown tool reference "${ref}" in ${absSkillPath}`);
    }
  }

  return { file: absSkillPath, issues };
}
