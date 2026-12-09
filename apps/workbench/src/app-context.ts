import type { ArtRecipeFamilyId } from "@pressmake/protocol";
import type { WorkbenchDom } from "./dom.js";
import type { SingleStageController } from "./stage-controller.js";
import type { StudioProjectSnapshot, PressMakeDesktopBridge, WorkbenchSurface, WorkbenchTab } from "./types.js";
import type { WorkbenchState } from "./state.js";
import type { createProjectsWorkspace } from "./projects-workspace.js";
import type { createPreviewStage } from "./preview-stage.js";
import type { createTuningPanel } from "./tuning.js";
import type { createAssetsWorkshop } from "./assets-workshop.js";
import type { createSkillsStudio } from "./skills-studio.js";
import type { createCodeDiff } from "./code-diff.js";
import type { createExportPopover } from "./exports.js";
import type { createStreamView } from "./stream-view.js";
import type { createTurnController } from "./turns.js";
import type { createSettingsModal } from "./settings-modal.js";
import type { CreatorSessionClient } from "./session/creator-session-client.js";
import type { StageObjectInspectorPanel } from "./session/object-inspector.js";
import type { UiModeController } from "./ui-mode.js";
import type { LiveGrowthController } from "./live-growth/types.js";

export interface WorkbenchShell {
  showToast(message: string, durationMs?: number): void;
  getSurface?(): WorkbenchSurface;
  getSurfaceNavGen?(): number;
  showHome?(opts?: { focus?: boolean; preserveWelcomePrep?: boolean }): void;
  showCommunity?(): void;
  enterWorkspace?(opts?: { tab?: WorkbenchTab; focus?: boolean; preserveWelcomePrep?: boolean }): void;
  setActiveTab(tab: WorkbenchTab, refreshCode?: boolean): void;
  updateStatusChrome(): void;
  writeClipboardText(text: string): Promise<void>;
  copyTextWithToast(text: string, label: string): Promise<void>;
  isAnyWriteRunning(): boolean;
  isSyncPendingSnapshot(snapshot: StudioProjectSnapshot | null): boolean;
  isCurrentWorkspaceRevision(snapshot: StudioProjectSnapshot): boolean;
  getWelcomePromptStyle?(): ArtRecipeFamilyId | null;
  setWelcomePromptStyle?(family: ArtRecipeFamilyId | null, opts?: { silent?: boolean }): void;
  decorateComposerPrompt?(prompt: string): string;
  setComposerPromptStyle?(family: ArtRecipeFamilyId | null, opts?: { silent?: boolean }): void;
  clearWelcomePromptStyle?(): void;
  clearComposerPromptStyle?(): void;
}

export interface WorkbenchAppContext {
  readonly dom: WorkbenchDom;
  readonly desktop: PressMakeDesktopBridge;
  readonly stage: SingleStageController;
  readonly state: WorkbenchState;
  readonly shell: WorkbenchShell;
  readonly uiMode: UiModeController;
  readonly projects: ReturnType<typeof createProjectsWorkspace>;
  readonly preview: ReturnType<typeof createPreviewStage>;
  readonly tuning: ReturnType<typeof createTuningPanel>;
  readonly assets: ReturnType<typeof createAssetsWorkshop>;
  readonly skills: ReturnType<typeof createSkillsStudio>;
  readonly revisions: ReturnType<typeof createCodeDiff>;
  readonly exporter: ReturnType<typeof createExportPopover>;
  readonly stream: ReturnType<typeof createStreamView>;
  readonly turns: ReturnType<typeof createTurnController>;
  readonly settings: ReturnType<typeof createSettingsModal>;
  readonly creatorSession?: CreatorSessionClient;
  readonly objectInspector?: StageObjectInspectorPanel;
  readonly liveGrowth?: LiveGrowthController;
}
