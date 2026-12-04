import { describe, expect, it } from "vitest";
import {
  CORE_WEB_ENGINE_IDS,
  OPTIONAL_ENGINE_PLUGINS,
  STUDIO_ENGINE_CATALOG,
  STUDIO_TEMPLATE_CATALOG,
  createEnginePluginRegistry,
  defaultSkeletonForEngine,
  inferEngineIdForSkeleton,
  isCoreWebEngine,
  isKnownEnginePluginId,
  isOptionalEnginePlugin,
  normalizeEnginePluginState,
  type EnginePluginDescriptor,
} from "./engine-catalog.js";

describe("Cut 4 — Optional Godot 4 Engine Plugin Architecture", () => {
  it("treats three-3d and phaser-2d as always-on core Web engines and godot-4 as default-disabled optional plugin", () => {
    expect(CORE_WEB_ENGINE_IDS).toEqual(["three-3d", "phaser-2d"]);
    expect(isCoreWebEngine("three-3d")).toBe(true);
    expect(isCoreWebEngine("phaser-2d")).toBe(true);
    expect(isCoreWebEngine("godot-4")).toBe(false);

    expect(OPTIONAL_ENGINE_PLUGINS).toHaveLength(1);
    expect(OPTIONAL_ENGINE_PLUGINS[0]).toMatchObject({
      id: "godot-4",
      engineId: "godot-4",
      category: "engine",
      core: false,
      defaultEnabled: false,
      requiresLocalBinary: true,
      autoEnableForExistingProject: true,
    });
    expect(isKnownEnginePluginId("godot-4")).toBe(true);
    expect(isKnownEnginePluginId("three-3d")).toBe(false);
    expect(isOptionalEnginePlugin("godot-4")).toBe(true);
    expect(isOptionalEnginePlugin("three-3d")).toBe(false);
  });

  it("hides disabled Godot 4 engine and templates from default Creator catalogs while keeping Web engines", () => {
    const registry = createEnginePluginRegistry();

    expect(registry.isEngineEnabled("three-3d")).toBe(true);
    expect(registry.isEngineEnabled("phaser-2d")).toBe(true);
    expect(registry.isEngineEnabled("godot-4")).toBe(false);
    expect(registry.isEngineEnabled("unknown-engine")).toBe(false);
    expect(registry.getState()).toEqual({ enabledPlugins: [] });

    const plugins = registry.listPlugins();
    expect(plugins).toHaveLength(1);
    expect(plugins[0]).toMatchObject({ id: "godot-4", enabled: false });

    const filteredEngines = registry.filterEngineCatalog(STUDIO_ENGINE_CATALOG);
    expect(filteredEngines.map((e) => e.engineId)).toEqual(["phaser-2d", "three-3d"]);
    expect(filteredEngines.some((e) => e.engineId === "godot-4")).toBe(false);

    const filteredTemplates = registry.filterTemplateCatalog(STUDIO_TEMPLATE_CATALOG);
    expect(filteredTemplates.length).toBeGreaterThan(0);
    expect(filteredTemplates.every((t) => t.engineId !== "godot-4")).toBe(true);
    expect(filteredTemplates.some((t) => t.engineId === "phaser-2d")).toBe(true);
    expect(filteredTemplates.some((t) => t.engineId === "three-3d")).toBe(true);
  });

  it("toggles optional engine plugins on and off and reflects changes in engine & template catalogs", () => {
    const registry = createEnginePluginRegistry();

    const enabledState = registry.setPluginEnabled("godot-4", true);
    expect(enabledState).toEqual({ enabledPlugins: ["godot-4"] });
    expect(registry.isEngineEnabled("godot-4")).toBe(true);
    expect(registry.getPlugin("godot-4")?.enabled).toBe(true);

    const enginesWithGodot = registry.filterEngineCatalog(STUDIO_ENGINE_CATALOG);
    expect(enginesWithGodot.map((e) => e.engineId)).toEqual(["phaser-2d", "three-3d", "godot-4"]);

    const templatesWithGodot = registry.filterTemplateCatalog(STUDIO_TEMPLATE_CATALOG);
    expect(templatesWithGodot.some((t) => t.engineId === "godot-4")).toBe(true);
    expect(templatesWithGodot.length).toBe(STUDIO_TEMPLATE_CATALOG.length);

    const disabledState = registry.setPluginEnabled("godot-4", false);
    expect(disabledState).toEqual({ enabledPlugins: [] });
    expect(registry.isEngineEnabled("godot-4")).toBe(false);
    expect(registry.filterEngineCatalog(STUDIO_ENGINE_CATALOG).map((e) => e.engineId)).toEqual([
      "phaser-2d",
      "three-3d",
    ]);

    expect(() => registry.setPluginEnabled("nonexistent-engine", true)).toThrow(/Unknown engine plugin/i);
  });

  it("seamlessly opens existing Godot projects via activeProjectEngineId, includeDisabled, or auto-enable", () => {
    const registry = createEnginePluginRegistry();
    expect(registry.isEngineEnabled("godot-4")).toBe(false);

    // Active existing Godot project appears in catalog without mutating persisted plugin state
    const forExistingGodot = registry.filterEngineCatalog(STUDIO_ENGINE_CATALOG, {
      activeProjectEngineId: "godot-4",
    });
    expect(forExistingGodot.map((e) => e.engineId)).toContain("godot-4");
    expect(registry.isEngineEnabled("godot-4")).toBe(false);

    const templatesForExisting = registry.filterTemplateCatalog(STUDIO_TEMPLATE_CATALOG, {
      activeProjectEngineId: "godot-4",
    });
    expect(templatesForExisting.some((t) => t.engineId === "godot-4")).toBe(true);

    // includeDisabled reveals full catalog for settings/developer surfaces
    expect(registry.filterEngineCatalog(STUDIO_ENGINE_CATALOG, { includeDisabled: true })).toHaveLength(
      STUDIO_ENGINE_CATALOG.length,
    );
    expect(registry.filterTemplateCatalog(STUDIO_TEMPLATE_CATALOG, { includeDisabled: true })).toHaveLength(
      STUDIO_TEMPLATE_CATALOG.length,
    );

    // ensureEnabledForProject auto-enables optional plugins flagged with autoEnableForExistingProject
    expect(registry.ensureEnabledForProject("three-3d")).toBe(false);
    expect(registry.ensureEnabledForProject("godot-4")).toBe(true);
    expect(registry.isEngineEnabled("godot-4")).toBe(true);
  });

  it("sanitizes persisted state, supports extensible future plugins, and preserves engine-catalog exports", () => {
    expect(normalizeEnginePluginState(["godot-4", "unknown", "godot-4", "  "])).toEqual({
      enabledPlugins: ["godot-4"],
    });
    expect(normalizeEnginePluginState({ enabledPlugins: ["godot-4", 42] })).toEqual({
      enabledPlugins: ["godot-4"],
    });
    expect(normalizeEnginePluginState(null)).toEqual({ enabledPlugins: [] });

    const registry = createEnginePluginRegistry(["unknown-id", "godot-4", "godot-4"]);
    expect(registry.getState()).toEqual({ enabledPlugins: ["godot-4"] });
    expect(registry.syncFromState({ enabledPlugins: [] })).toEqual({ enabledPlugins: [] });
    expect(registry.isEngineEnabled("godot-4")).toBe(false);

    // Extensible pattern: register an additional future engine plugin cleanly
    const futurePlugin: EnginePluginDescriptor = {
      id: "love-2d",
      engineId: "love-2d",
      name: "LÖVE 2D Engine",
      nameZh: "LÖVE 2D 引擎插件",
      description: "Optional Lua 2D desktop engine plugin.",
      descriptionZh: "可选 Lua 2D 桌面引擎插件。",
      category: "engine",
      core: false,
      defaultEnabled: false,
      requiresLocalBinary: true,
      autoEnableForExistingProject: true,
    };
    const extended = createEnginePluginRegistry(["love-2d"], [...OPTIONAL_ENGINE_PLUGINS, futurePlugin]);
    expect(extended.listPlugins().map((p) => [p.id, p.enabled])).toEqual([
      ["godot-4", false],
      ["love-2d", true],
    ]);
    expect(extended.isEngineEnabled("love-2d")).toBe(true);
    expect(extended.isEngineEnabled("godot-4")).toBe(false);

    // Existing engine-catalog helpers remain unbroken
    expect(inferEngineIdForSkeleton("sunlit-cove")).toBe("phaser-2d");
    expect(inferEngineIdForSkeleton("sand-kite-rescue")).toBe("three-3d");
    expect(inferEngineIdForSkeleton("lantern-hopper")).toBe("godot-4");
    expect(defaultSkeletonForEngine("three-3d")).toBe("sand-kite-rescue");
  });
});
