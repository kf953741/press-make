import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PLUGIN_MANIFEST_FILENAME,
  discoverPluginManifests,
  loadPluginManifestFromDir,
  validatePluginManifest,
} from "./plugin-manifest.js";

const dirs: string[] = [];

async function makeTempDir(prefix = "pm-plugin-"): Promise<string> {
  const d = await mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}

async function createValidPluginFixture(pluginDir: string, id = "retro-arcade-pack"): Promise<void> {
  await mkdir(path.join(pluginDir, "templates", "pixel-racer"), { recursive: true });
  await mkdir(path.join(pluginDir, "skills", "juice"), { recursive: true });
  await mkdir(path.join(pluginDir, "targets"), { recursive: true });
  await mkdir(path.join(pluginDir, "deploy"), { recursive: true });
  await mkdir(path.join(pluginDir, "generators"), { recursive: true });

  await writeFile(path.join(pluginDir, "templates", "pixel-racer", "template.json"), "{}");
  await writeFile(path.join(pluginDir, "skills", "juice", "SKILL.md"), "# Juice Skill\nAdd hitstop.");
  await writeFile(path.join(pluginDir, "targets", "arcade-cabinet.json"), "{}");
  await writeFile(path.join(pluginDir, "deploy", "custom-cdn.json"), "{}");
  await writeFile(path.join(pluginDir, "generators", "chiptune-sfx.json"), "{}");

  const manifest = {
    schemaVersion: 1,
    id,
    name: "Retro Arcade Pack",
    version: "1.2.3",
    description: "Declarative retro templates, skills, export and deploy profiles.",
    author: "Press Make Community",
    license: "MIT",
    permissions: ["read:assets", "network:deploy"],
    contributes: {
      templates: [
        {
          id: "pixel-racer",
          name: "Pixel Racer",
          engine: "phaser-2d",
          entryPath: "templates/pixel-racer/template.json",
          tags: ["arcade", "2d"],
        },
      ],
      skills: [
        {
          slug: "arcade-juice",
          entryPath: "skills/juice/SKILL.md",
        },
      ],
      exportTargets: [
        {
          id: "arcade-cabinet",
          name: "Arcade Cabinet",
          entryPath: "targets/arcade-cabinet.json",
        },
      ],
      deployProviders: [
        {
          id: "custom-cdn",
          name: "Custom CDN",
          entryPath: "deploy/custom-cdn.json",
        },
      ],
      assetGenerators: [
        {
          id: "chiptune-sfx",
          name: "Chiptune SFX",
          kind: "sfx",
          entryPath: "generators/chiptune-sfx.json",
        },
      ],
    },
  };
  await writeFile(path.join(pluginDir, PLUGIN_MANIFEST_FILENAME), JSON.stringify(manifest, null, 2));
}

afterEach(async () => {
  for (const d of dirs.splice(0)) {
    await rm(d, { recursive: true, force: true });
  }
});

describe("Declarative Schema v1 Plugin Manifest Loader", () => {
  it("validates a complete declarative manifest across all 5 contribution types", () => {
    const res = validatePluginManifest({
      schemaVersion: 1,
      id: "pixel-pack",
      name: "Pixel Pack",
      version: "0.4.0-beta.1",
      permissions: [],
      contributes: {
        templates: [{ id: "top-down", name: "Top Down", engine: "phaser-2d", entryPath: "tpl/top-down" }],
        skills: [{ slug: "pixel-polish", entryPath: "skills/SKILL.md" }],
        exportTargets: [{ id: "kiosk-web", name: "Kiosk", entryPath: "targets/kiosk.json" }],
        deployProviders: [{ id: "my-r2", name: "My R2", entryPath: "deploy/r2.yaml" }],
        assetGenerators: [{ id: "retro-sfx", name: "Retro SFX", kind: "sfx", entryPath: "gen/sfx.json" }],
      },
    });
    expect(res.ok).toBe(true);
  });

  it("rejects non-kebab IDs, bad semver, unknown permissions, traversal paths, and executable JS entrypoints", () => {
    const res = validatePluginManifest({
      schemaVersion: 2,
      id: "Bad_ID",
      name: "Broken",
      version: "1.2",
      permissions: ["exec:shell"],
      contributes: {
        skills: [{ slug: "evil", entryPath: "../outside/SKILL.md" }],
        exportTargets: [{ id: "run-code", name: "Run Code", entryPath: "scripts/evil.js" }],
      },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors.some((e) => e.includes("schemaVersion"))).toBe(true);
      expect(res.errors.some((e) => e.includes("kebab-case"))).toBe(true);
      expect(res.errors.some((e) => e.includes("SemVer"))).toBe(true);
      expect(res.errors.some((e) => e.includes("permission"))).toBe(true);
      expect(res.errors.some((e) => e.includes("unsafe"))).toBe(true);
      expect(res.errors.some((e) => e.includes("executable"))).toBe(true);
    }
  });

  it("loads a valid plugin directory and verifies manifest SHA-256 and entries", async () => {
    const root = await makeTempDir();
    const pluginDir = path.join(root, "retro-arcade-pack");
    await createValidPluginFixture(pluginDir);

    const loaded = await loadPluginManifestFromDir(pluginDir);
    expect(loaded.manifest.id).toBe("retro-arcade-pack");
    expect(loaded.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(loaded.resolvedEntries)).toHaveLength(5);
  });

  it.skipIf(process.platform === "win32")("rejects symlinked plugin manifests and symlinked entries", async () => {
    const root = await makeTempDir();
    const outside = await makeTempDir("pm-outside-");
    const secretFile = path.join(outside, "SKILL.md");
    await writeFile(secretFile, "# Secret");

    const pluginDir = path.join(root, "linked-entry-plugin");
    await mkdir(path.join(pluginDir, "skills"), { recursive: true });
    await symlink(secretFile, path.join(pluginDir, "skills", "SKILL.md"));
    await writeFile(
      path.join(pluginDir, PLUGIN_MANIFEST_FILENAME),
      JSON.stringify({
        schemaVersion: 1,
        id: "linked-entry-plugin",
        name: "Linked Entry",
        version: "1.0.0",
        permissions: [],
        contributes: {
          skills: [{ slug: "linked", entryPath: "skills/SKILL.md" }],
        },
      }),
    );

    await expect(loadPluginManifestFromDir(pluginDir)).rejects.toThrow(/symlink/i);
  });

  it.skipIf(process.platform === "win32")("discovers valid plugins across roots, enforces duplicate precedence, and isolates invalid/symlinked plugins", async () => {
    const root1 = await makeTempDir("pm-plugins-r1-");
    const root2 = await makeTempDir("pm-plugins-r2-");
    const outside = await makeTempDir("pm-plugins-ext-");

    await createValidPluginFixture(path.join(root1, "retro-arcade-pack"), "retro-arcade-pack");
    // Duplicate ID in root2 should be skipped with an issue
    await createValidPluginFixture(path.join(root2, "retro-arcade-pack-dup"), "retro-arcade-pack");
    // Distinct valid plugin in root2
    await createValidPluginFixture(path.join(root2, "cozy-kit"), "cozy-kit");
    // Malformed plugin in root1
    const badDir = path.join(root1, "broken-plugin");
    await mkdir(badDir, { recursive: true });
    await writeFile(path.join(badDir, PLUGIN_MANIFEST_FILENAME), "{not-valid-json");
    // Symlinked plugin dir in root1
    await symlink(outside, path.join(root1, "linked-plugin"), "dir");

    const result = await discoverPluginManifests([
      root1,
      path.join(root1, "does-not-exist"),
      root2,
    ]);

    expect(result.plugins.map((p) => p.manifest.id)).toEqual(["retro-arcade-pack", "cozy-kit"]);
    expect(result.issues.some((i) => i.code === "invalid_manifest")).toBe(true);
    expect(result.issues.some((i) => i.code === "sandbox_violation")).toBe(true);
    expect(result.issues.some((i) => i.code === "duplicate_id" && i.pluginId === "retro-arcade-pack")).toBe(true);
  });
});

describe("directory contribution boundaries", () => {
  it("verifies nested declarative files and rejects executable descendants and symlinks", async () => {
    const pluginDir = await makeTempDir();
    await createValidPluginFixture(pluginDir);
    const manifestPath = path.join(pluginDir, PLUGIN_MANIFEST_FILENAME);
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.contributes.templates[0].entryPath = "templates/pixel-racer";
    await writeFile(manifestPath, JSON.stringify(manifest));
    const nested = path.join(pluginDir, "templates", "pixel-racer", "config", "levels");
    await mkdir(nested, { recursive: true });
    await writeFile(path.join(nested, "level.json"), "{}");
    await expect(loadPluginManifestFromDir(pluginDir)).resolves.toHaveProperty("manifest");
    for (const filename of ["run.EXE", "run.command", "run.ps1", "helper.node", "helper Dylib.dylib"]) {
      const badFile = path.join(nested, filename);
      await writeFile(badFile, "fixture");
      await expect(loadPluginManifestFromDir(pluginDir)).rejects.toThrow(/executable file extension|unsafe/i);
      await rm(badFile);
    }
    if (process.platform !== "win32") {
      await symlink(path.join(pluginDir, "skills"), path.join(nested, "linked"));
      await expect(loadPluginManifestFromDir(pluginDir)).rejects.toThrow(/symlink/i);
    }
  });

  it("bounds directory contribution depth", async () => {
    const pluginDir = await makeTempDir();
    await createValidPluginFixture(pluginDir);
    const manifestPath = path.join(pluginDir, PLUGIN_MANIFEST_FILENAME);
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.contributes.templates[0].entryPath = "templates/pixel-racer";
    await writeFile(manifestPath, JSON.stringify(manifest));
    await mkdir(path.join(pluginDir, "templates", "pixel-racer", ...Array<string>(20).fill("nested")), { recursive: true });
    await expect(loadPluginManifestFromDir(pluginDir)).rejects.toThrow(/maximum depth/i);
  });
});
