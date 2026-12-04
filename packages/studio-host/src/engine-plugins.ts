import type {
  StudioEngineCatalogItem,
  StudioTemplateCatalogItem,
} from "@pressmake/protocol";

export const CORE_WEB_ENGINE_IDS = ["three-3d", "phaser-2d"] as const;
export type CoreWebEngineId = (typeof CORE_WEB_ENGINE_IDS)[number];

export type EnginePluginId = "godot-4";

export interface EnginePluginDescriptor {
  readonly id: string;
  readonly engineId: string;
  readonly name: string;
  readonly nameZh: string;
  readonly description: string;
  readonly descriptionZh: string;
  readonly category: "engine";
  readonly core: false;
  readonly defaultEnabled: boolean;
  readonly requiresLocalBinary: boolean;
  readonly autoEnableForExistingProject: boolean;
}

export interface EnginePluginStatus extends EnginePluginDescriptor {
  readonly enabled: boolean;
} 

export interface EnginePluginState {
  enabledPlugins: string[];
}

export interface EngineCatalogFilterOptions {
  includeDisabled?: boolean;
  activeProjectEngineId?: string;
}

export interface EnginePluginRegistry {
  listPlugins(): EnginePluginStatus[];
  getPlugin(pluginIdOrEngineId: string): EnginePluginStatus | undefined;
  isCoreEngine(engineId: string): boolean;
  isEngineEnabled(engineId: string): boolean;
  setPluginEnabled(pluginId: string, enabled: boolean): EnginePluginState;
  getState(): EnginePluginState;
  syncFromState(state: Partial<EnginePluginState> | readonly string[] | undefined): EnginePluginState;
  ensureEnabledForProject(engineId: string | undefined): boolean;
  filterEngineCatalog<T extends Pick<StudioEngineCatalogItem, "engineId">>(
    catalog: readonly T[],
    options?: EngineCatalogFilterOptions,
  ): T[];
  filterTemplateCatalog<T extends Pick<StudioTemplateCatalogItem, "engineId">>(
    templates: readonly T[],
    options?: EngineCatalogFilterOptions,
  ): T[];
}

const CORE_WEB_ENGINE_SET: ReadonlySet<string> = new Set<string>(CORE_WEB_ENGINE_IDS);

export const OPTIONAL_ENGINE_PLUGINS: readonly EnginePluginDescriptor[] = [
  {
    id: "godot-4",
    engineId: "godot-4",
    name: "Godot 4 Engine",
    nameZh: "Godot 4 原生引擎插件",
    description:
      "Optional local Godot 4.3+ engine plugin for GDScript projects, headless validation, and Web export templates.",
    descriptionZh:
      "可选本地 Godot 4.3+ 引擎插件，提供 GDScript 工程、无头检查与单线程 Web 导出模板（需安装本地 Godot 4）。",
    category: "engine",
    core: false,
    defaultEnabled: false,
    requiresLocalBinary: true,
    autoEnableForExistingProject: true,
  },
] as const;

export function isCoreWebEngine(engineId: string): engineId is CoreWebEngineId {
  return CORE_WEB_ENGINE_SET.has(engineId);
}

export function isKnownEnginePluginId(id: string): id is EnginePluginId {
  return OPTIONAL_ENGINE_PLUGINS.some((plugin) => plugin.id === id);
}

export function isOptionalEnginePlugin(
  engineId: string,
  plugins: readonly EnginePluginDescriptor[] = OPTIONAL_ENGINE_PLUGINS,
): boolean {
  return plugins.some((plugin) => plugin.engineId === engineId || plugin.id === engineId);
}

export function normalizeEnginePluginState(
  raw: unknown,
  plugins: readonly EnginePluginDescriptor[] = OPTIONAL_ENGINE_PLUGINS,
): EnginePluginState {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { enabledPlugins?: unknown }).enabledPlugins)
      ? (raw as { enabledPlugins: unknown[] }).enabledPlugins
      : [];
  const enabledSet = new Set<string>();
  for (const item of list) {
    if (typeof item !== "string") continue;
    const normalized = item.trim();
    if (!normalized) continue;
    const matched = plugins.find((p) => p.id === normalized || p.engineId === normalized);
    if (matched) enabledSet.add(matched.id);
  }
  return {
    enabledPlugins: plugins.filter((p) => enabledSet.has(p.id)).map((p) => p.id),
  };
}

/**
 * Creates a stateful, extensible registry for optional engine plugins (such as Godot 4).
 * Core Web engines (`three-3d`, `phaser-2d`) are always enabled and never gated by plugins.
 */
export function createEnginePluginRegistry(
  initialEnabled?: readonly string[],
  plugins: readonly EnginePluginDescriptor[] = OPTIONAL_ENGINE_PLUGINS,
): EnginePluginRegistry {
  const descriptors: readonly EnginePluginDescriptor[] = plugins.map((plugin) => ({ ...plugin }));
  const enabledIds = new Set<string>();

  const findDescriptor = (pluginIdOrEngineId: string): EnginePluginDescriptor | undefined => {
    const key = pluginIdOrEngineId.trim();
    if (!key) return undefined;
    return descriptors.find((plugin) => plugin.id === key || plugin.engineId === key);
  };

  const resetTo = (explicitEnabled?: readonly string[]): void => {
    enabledIds.clear();
    for (const plugin of descriptors) {
      if (plugin.defaultEnabled) {
        enabledIds.add(plugin.id);
      }
    }
    if (explicitEnabled) {
      for (const rawId of explicitEnabled) {
        if (typeof rawId !== "string") continue;
        const matched = findDescriptor(rawId);
        if (matched) {
          enabledIds.add(matched.id);
        }
      }
    }
  };

  resetTo(initialEnabled);

  const getState = (): EnginePluginState => ({
    enabledPlugins: descriptors.filter((p) => enabledIds.has(p.id)).map((p) => p.id),
  });

  const isEngineEnabled = (engineId: string): boolean => {
    if (isCoreWebEngine(engineId)) {
      return true;
    }
    const matched = findDescriptor(engineId);
    return matched ? enabledIds.has(matched.id) : false;
  };

  const shouldIncludeEngine = (
    engineId: string,
    options?: EngineCatalogFilterOptions,
  ): boolean => {
    if (options?.includeDisabled === true) {
      return true;
    }
    if (isEngineEnabled(engineId)) {
      return true;
    }
    if (options?.activeProjectEngineId && options.activeProjectEngineId === engineId) {
      return true;
    }
    return false;
  };

  return {
    listPlugins(): EnginePluginStatus[] {
      return descriptors.map((plugin) => ({
        ...plugin,
        enabled: enabledIds.has(plugin.id),
      }));
    },

    getPlugin(pluginIdOrEngineId: string): EnginePluginStatus | undefined {
      const matched = findDescriptor(pluginIdOrEngineId);
      return matched ? { ...matched, enabled: enabledIds.has(matched.id) } : undefined;
    },

    isCoreEngine(engineId: string): boolean {
      return isCoreWebEngine(engineId);
    },

    isEngineEnabled,

    setPluginEnabled(pluginId: string, enabled: boolean): EnginePluginState {
      const matched = findDescriptor(pluginId);
      if (!matched) {
        throw new Error(`Unknown engine plugin: "${pluginId}"`);
      }
      if (enabled) {
        enabledIds.add(matched.id);
      } else {
        enabledIds.delete(matched.id);
      }
      return getState();
    },

    getState,

    syncFromState(state: Partial<EnginePluginState> | readonly string[] | undefined): EnginePluginState {
      const normalized = normalizeEnginePluginState(state, descriptors);
      enabledIds.clear();
      for (const id of normalized.enabledPlugins) {
        enabledIds.add(id);
      }
      return getState();
    },

    ensureEnabledForProject(engineId: string | undefined): boolean {
      if (!engineId) return false;
      const matched = findDescriptor(engineId);
      if (!matched || !matched.autoEnableForExistingProject) {
        return false;
      }
      enabledIds.add(matched.id);
      return true;
    },

    filterEngineCatalog<T extends Pick<StudioEngineCatalogItem, "engineId">>(
      catalog: readonly T[],
      options?: EngineCatalogFilterOptions,
    ): T[] {
      return catalog.filter((item) => shouldIncludeEngine(item.engineId, options));
    },

    filterTemplateCatalog<T extends Pick<StudioTemplateCatalogItem, "engineId">>(
      templates: readonly T[],
      options?: EngineCatalogFilterOptions,
    ): T[] {
      return templates.filter((tpl) => shouldIncludeEngine(tpl.engineId, options));
    },
  };
}
