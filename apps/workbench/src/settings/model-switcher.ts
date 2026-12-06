import type { ByokPresetId } from "@pressmake/protocol";
import type { ProviderCapabilityFilter } from "../ai-config.js";
import { createCompactModelSwitcherController } from "../model-switcher/index.js";
import type { ByokModelDiscoveryResult } from "../types.js";
import type {
  LegacySettingsModalTarget,
  SettingsLocalState,
  SettingsModalContext,
} from "./types.js";

export interface ModelSwitcherCallbacks {
  getFallbackCatalogForPreset(presetId: ByokPresetId): ByokModelDiscoveryResult;
  loadByokModelsForPreset(
    presetId: ByokPresetId,
    opts?: { forceRefresh?: boolean; silent?: boolean },
  ): Promise<ByokModelDiscoveryResult | null>;
  refreshMediaCapabilities(): Promise<void>;
  updateAiFooterChrome(): void;
  openAiSettingsModal(
    preferredTarget?: LegacySettingsModalTarget,
    preferredByokPreset?: ByokPresetId,
    opts?: {
      providerFilter?: ProviderCapabilityFilter;
      expandProviderId?: string;
    },
  ): Promise<void>;
}

export function createModelSwitcherController(
  context: SettingsModalContext,
  localState: SettingsLocalState,
  callbacks: ModelSwitcherCallbacks,
) {
  return createCompactModelSwitcherController(context, localState, callbacks);
}
