import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { SKILL_SLUG_PATTERN, type CodingSkill } from "@pressmake/protocol";
import { resolveHealthyTempDir } from "./codex/discovery.js";

export async function stageCodingSkills(skills: readonly CodingSkill[]) {
  if (!skills.length) return null;
  const tempRoot = resolveHealthyTempDir();
  const root = await mkdtemp(path.join(await realpath(tempRoot).catch(() => tempRoot), "pressmake-skills-"));
  const files = new Map<string, string>();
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
    }
    return { root, files, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
