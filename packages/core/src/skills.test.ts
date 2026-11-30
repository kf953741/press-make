import { constants, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deleteProjectCustomSkill, getProjectSkillsDir, listAvailableSkills, saveProjectCustomSkill } from "./skills.js";

const hooks = vi.hoisted(() => ({
  beforeOpen: undefined as ((file: string, flags: number) => void) | undefined,
  afterOpen: undefined as ((file: string) => void) | undefined,
  afterWrite: undefined as (() => void) | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    openSync(file: string, flags: number, mode?: number) {
      hooks.beforeOpen?.(file, flags);
      const fd = fs.openSync(file, flags, mode);
      hooks.afterOpen?.(file);
      return fd;
    },
    writeFileSync(file: Parameters<typeof fs.writeFileSync>[0], data: Parameters<typeof fs.writeFileSync>[1]) {
      fs.writeFileSync(file, data);
      if (typeof file === "number") hooks.afterWrite?.();
    },
  };
});

const workspaces: string[] = [];

async function tempWorkspace() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pm-verified-skills-"));
  workspaces.push(dir);
  return dir;
}

async function writeSkill(root: string, slug: string, markdown: string) {
  const dir = path.join(root, slug);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "SKILL.md");
  await writeFile(file, markdown);
  return file;
}

const skillInput = { slug: "camera-shake", name: "Camera shake", description: "Visual effects", body: "Apply a small shake." };

afterEach(async () => {
  hooks.beforeOpen = hooks.afterOpen = hooks.afterWrite = undefined;
  for (const workspace of workspaces.splice(0)) await rm(workspace, { force: true, recursive: true });
});

describe("Project skill mutation and discovery", () => {
  it("exclusively creates a temporary file and preserves files occupying the generated name", async () => {
    const workspace = await tempWorkspace();
    let occupied = "";
    hooks.beforeOpen = (file, flags) => {
      if (!file.endsWith(".tmp")) return;
      expect(flags & constants.O_CREAT).toBeTruthy();
      expect(flags & constants.O_EXCL).toBeTruthy();
      occupied = file;
      writeFileSync(file, "already exists");
    };
    await expect(saveProjectCustomSkill(workspace, skillInput)).rejects.toMatchObject({ code: "EEXIST" });
    // The Linux descriptor path closes with the operation. Inspect the original directory by name.
    const dir = path.join(getProjectSkillsDir(workspace), skillInput.slug);
    expect(await readFile(path.join(dir, path.basename(occupied)), "utf8")).toBe("already exists");
    expect(await readdir(dir)).toEqual([path.basename(occupied)]);
  });

  it.skipIf(process.platform === "win32")("refuses linked skill hierarchies on save and delete", async () => {
    const workspace = await tempWorkspace();
    const outside = await tempWorkspace();
    const outsideFile = await writeSkill(outside, skillInput.slug, "external skill");
    await mkdir(path.join(workspace, ".pressmake"));
    await symlink(outside, getProjectSkillsDir(workspace), "dir");
    await expect(saveProjectCustomSkill(workspace, skillInput)).rejects.toThrow(/symlink/i);
    await expect(deleteProjectCustomSkill(workspace, skillInput.slug)).rejects.toThrow(/symlink/i);
    expect(await readFile(outsideFile, "utf8")).toBe("external skill");
  });

  it.skipIf(process.platform === "win32")("fences the final save if the skills parent is replaced after staging", async () => {
    const workspace = await tempWorkspace();
    const outside = await tempWorkspace();
    const external = await writeSkill(outside, skillInput.slug, "external skill");
    const root = getProjectSkillsDir(workspace);
    const parked = root + "-parked";
    await writeSkill(root, skillInput.slug, "original skill");
    hooks.afterWrite = () => {
      renameSync(root, parked);
      symlinkSync(outside, root, "dir");
    };
    await expect(saveProjectCustomSkill(workspace, skillInput)).rejects.toThrow(/directory changed/i);
    expect(await readFile(path.join(parked, skillInput.slug, "SKILL.md"), "utf8")).toBe("original skill");
    expect(await readFile(external, "utf8")).toBe("external skill");
    expect(await readdir(path.dirname(external))).toEqual(["SKILL.md"]);
  });

  it.skipIf(process.platform === "win32")("fences deletion if the slug directory is replaced after opening the skill file", async () => {
    const workspace = await tempWorkspace();
    const outside = await tempWorkspace();
    const external = await writeSkill(outside, skillInput.slug, "external skill");
    const original = await writeSkill(getProjectSkillsDir(workspace), skillInput.slug, "original skill");
    const dir = path.dirname(original);
    hooks.afterOpen = (file) => {
      if (path.basename(file) !== "SKILL.md") return;
      renameSync(dir, dir + "-parked");
      symlinkSync(path.dirname(external), dir, "dir");
    };
    await expect(deleteProjectCustomSkill(workspace, skillInput.slug)).rejects.toThrow(/directory changed/i);
    expect(await readFile(path.join(dir + "-parked", "SKILL.md"), "utf8")).toBe("original skill");
    expect(await readFile(external, "utf8")).toBe("external skill");
  });

  it("preserves supporting files when deleting and rejects slugs composed of numbers", async () => {
    const workspace = await tempWorkspace();
    const entry = await saveProjectCustomSkill(workspace, { ...skillInput, expectedSha256Hex: null });
    const supportingPath = path.join(path.dirname(entry.filePath), "reference.md");
    await writeFile(supportingPath, "external notes");
    await expect(deleteProjectCustomSkill(workspace, entry.slug)).resolves.toEqual({ slug: entry.slug, deleted: true });
    await expect(readFile(entry.filePath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(supportingPath, "utf8")).toBe("external notes");
    await expect(saveProjectCustomSkill(workspace, { ...skillInput, slug: "50" })).rejects.toThrow("at least one letter");
    await expect(deleteProjectCustomSkill(workspace, "12")).rejects.toThrow("at least one letter");
  });

  it("uses project > engine > studio precedence and skips invalid overrides", async () => {
    const workspaceDir = await tempWorkspace();
    const studioSkillsDir = await tempWorkspace();
    const engineSkillsDir = await tempWorkspace();
    const projectSkillsDir = getProjectSkillsDir(workspaceDir);
    for (const root of [studioSkillsDir, engineSkillsDir, projectSkillsDir]) {
      await writeSkill(root, "shared-slug", path.basename(root));
    }
    await writeSkill(studioSkillsDir, "engine-wins", "studio fallback");
    await writeSkill(engineSkillsDir, "engine-wins", "engine instructions");
    await writeSkill(projectSkillsDir, "engine-wins", "---\nname: malformed: YAML\n---\nnever loads");
    await writeSkill(projectSkillsDir, "50", "numeric slug");
    await writeSkill(projectSkillsDir, "multi-line", "---\r\nname: |\r\n  Line one\r\n  line two\r\n---meta: safe\r\n---\r\nBody\r\n");
    const available = await listAvailableSkills({ workspaceDir, studioSkillsDir, engineSkillsDir, engineId: "fixture" });
    expect(available).toMatchObject([
      { slug: "multi-line", scope: "project", name: "Line one\nline two", body: "Body" },
      { slug: "shared-slug", scope: "project", body: "skills" },
      { slug: "engine-wins", scope: "engine", body: "engine instructions", engineId: "fixture" },
    ]);
  });
});
