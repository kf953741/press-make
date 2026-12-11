import type { ArtRecipeFamilyId } from "@pressmake/protocol";
import type { WorkbenchLocale } from "../i18n.js";
import type { ProjectedStageObject, PressMakeDesktopBridge, StudioProjectSnapshot } from "../types.js";
import type { CreatorSessionClient } from "../session/creator-session-client.js";
import type { StageObjectInspectorPanel } from "../session/object-inspector.js";
import type { SingleStageController } from "../stage-controller.js";
import { createArtRecipeSwitcher, type ArtRecipeSwitcherPanel } from "./art-recipe-switcher.js";
import { createFastBriefBar, type FastBriefBarController } from "./fast-brief-bar.js";
import { createFeelABPanel, type FeelABPanel } from "./feel-ab-panel.js";
import {
  createShareFeedbackPanel,
  type LocateFeedbackTargetContext,
  type ShareFeedbackPanel,
} from "./share-feedback-panel.js";

export * from "./fast-brief-bar.js";
export * from "./art-recipe-switcher.js";
export * from "./feel-ab-panel.js";
export * from "./qualification-badge.js";
export * from "./share-feedback-panel.js";

export interface StudioUxCoordinatorOptions {
  readonly desktop: PressMakeDesktopBridge;
  readonly creatorSession: CreatorSessionClient;
  readonly objectInspector: StageObjectInspectorPanel;
  readonly stage: SingleStageController;
  readonly getProjectSnapshot: () => StudioProjectSnapshot | null;
  readonly getLocale?: () => WorkbenchLocale;
  readonly getShareRevision: () => number | null;
  readonly getEffectiveParamValue: (key: string, fallback: number | boolean) => number | boolean;
  readonly setActiveTab: (tab: "game" | "tuning" | "assets") => void;
  readonly closePublishModals: () => void;
  readonly onStatusChange: () => void;
  readonly onQualificationDirty?: () => void;
  readonly onDraftStyleChange?: (owner: string, family: ArtRecipeFamilyId | null) => void;
  readonly copyText?: (text: string) => Promise<void> | void;
  readonly showToast?: (msg: string, durationMs?: number) => void;
}

export interface StudioUxCoordinator {
  readonly welcomeBrief: FastBriefBarController;
  readonly composerBrief: FastBriefBarController;
  readonly artRecipeSwitcher: ArtRecipeSwitcherPanel;
  readonly feelAbPanel: FeelABPanel;
  readonly shareFeedbackPanel: ShareFeedbackPanel;
  setActiveDraftOwner(owner: string, placement: "welcome" | "composer"): void;
  getDraftStyle(owner: string): ArtRecipeFamilyId | null;
  setDraftStyle(owner: string, family: ArtRecipeFamilyId | null, opts?: { silent?: boolean }): void;
  clearDraftStyle(owner: string): void;
  decorateComposerPrompt(prompt: string): string;
  clearWelcomePromptStyle(): void;
  clearComposerPromptStyle(): void;
  syncProjectState(snap: StudioProjectSnapshot | null): void;
  renderAll(): void;
  refreshLocale(): void;
  syncEditAvailability(): void;
  dispose(): void;
}

export function createStudioUxCoordinator(
  opts: StudioUxCoordinatorOptions,
): StudioUxCoordinator {
  const composerInputEl = document.getElementById("composer-input") as HTMLTextAreaElement | null;
  const draftStyles = new Map<string, ArtRecipeFamilyId | null>();
  let activeDraftOwner = "home";

  const sharedBrief = createFastBriefBar({
    container: document.getElementById("composer-fast-brief-bar"),
    inputEl: composerInputEl,
    desktop: opts.desktop,
    placement: "welcome",
    ...(opts.getLocale ? { getLocale: opts.getLocale } : {}),
    onSelectRecipeFamily: (family) => {
      if (family === null) draftStyles.delete(activeDraftOwner);
      else draftStyles.set(activeDraftOwner, family);
      opts.onDraftStyleChange?.(activeDraftOwner, family);
    },
  });

  const getCurrentProjectOwner = (): string | null => opts.getProjectSnapshot()?.projectSessionId ?? null;

  const setActiveDraftOwner = (owner: string, placement: "welcome" | "composer"): void => {
    activeDraftOwner = owner;
    sharedBrief.setMenuOpen(false);
    sharedBrief.setPlacement(placement);
    sharedBrief.setSelectedRecipeFamily(draftStyles.get(owner) ?? null, { silent: true });
  };

  const getDraftStyle = (owner: string): ArtRecipeFamilyId | null => draftStyles.get(owner) ?? null;

  const setDraftStyle = (
    owner: string,
    family: ArtRecipeFamilyId | null,
    styleOpts?: { silent?: boolean },
  ): void => {
    if (family === null) draftStyles.delete(owner);
    else draftStyles.set(owner, family);
    if (owner === activeDraftOwner) {
      sharedBrief.setSelectedRecipeFamily(family, { silent: styleOpts?.silent ?? true });
    } else if (styleOpts?.silent === false) {
      opts.onDraftStyleChange?.(owner, family);
    }
  };

  const clearDraftStyle = (owner: string): void => {
    setDraftStyle(owner, null, { silent: true });
  };

  const chatNewBtn = document.getElementById("btn-chat-new");
  const onChatNew = () => {
    const projectOwner = getCurrentProjectOwner();
    if (projectOwner) clearDraftStyle(projectOwner);
  };
  chatNewBtn?.addEventListener("click", onChatNew);

  const isStageBindingLive = () =>
    Boolean(
      opts.stage.getLastProjection()?.objects.some(
        (object) =>
          object.objectId === "world-art-recipe" &&
          object.editableProps?.some((spec) => spec.key === "artRecipeId"),
      ),
    );

  const artRecipeSwitcher = createArtRecipeSwitcher({
    container: document.getElementById("stage-art-recipe-bar"),
    desktop: opts.desktop,
    creatorSession: opts.creatorSession,
    stage: opts.stage,
    isStageBindingLive,
    getProjectSnapshot: opts.getProjectSnapshot,
    ...(opts.getLocale ? { getLocale: opts.getLocale } : {}),
    onApplied: () => opts.onStatusChange(),
    ...(opts.showToast ? { showToast: opts.showToast } : {}),
  });

  let wasStageArtLive = isStageBindingLive();
  const unsubscribeProjection = opts.stage.bridge?.onProjection?.(() => {
    const nextLive = isStageBindingLive();
    if (nextLive !== wasStageArtLive) {
      wasStageArtLive = nextLive;
      artRecipeSwitcher.render();
    }
  });

  const feelAbPanel = createFeelABPanel({
    container: document.getElementById("studio-feel-ab-panel"),
    desktop: opts.desktop,
    creatorSession: opts.creatorSession,
    getProjectSnapshot: opts.getProjectSnapshot,
    getEffectiveParamValue: opts.getEffectiveParamValue,
    onAdopted: () => opts.onStatusChange(),
    ...(opts.showToast ? { showToast: opts.showToast } : {}),
  });

  const handleLocateFeedback = (ctx: LocateFeedbackTargetContext): void => {
    opts.closePublishModals();
    const projection = opts.stage.getLastProjection();
    const targetEntity = ctx.entityId
      ? projection?.objects.find((e) => e.objectId === ctx.entityId && (e.sceneId ?? projection.sceneId) === ctx.sceneId)
      : undefined;

    if (ctx.entityId && targetEntity && opts.stage.getBridgeMode() === "connected") {
      opts.setActiveTab("game");
      void opts.stage.bridge.select(ctx.entityId);
      const projected: ProjectedStageObject = {
        objectId: ctx.entityId,
        sceneId: targetEntity?.sceneId ?? ctx.sceneId,
        label: targetEntity?.label ?? ctx.entityId,
        kind: targetEntity?.kind ?? "entity",
        ...(targetEntity?.tuningKeys ? { tuningKeys: targetEntity.tuningKeys } : {}),
        ...(targetEntity?.assetSlotId !== undefined ? { assetSlotId: targetEntity.assetSlotId } : {}),
        ...(targetEntity?.editableProps ? { editableProps: targetEntity.editableProps } : {}),
        ...(targetEntity?.props ? { props: targetEntity.props } : {}),
      };
      opts.objectInspector.render(projected);
      opts.showToast?.(
        `已定位反馈对象 ${projected.label}（场景 ${ctx.sceneId} · 书签 ${ctx.bookmarkId}）`,
        2800,
      );
      return;
    }

    opts.setActiveTab("tuning");
    opts.showToast?.(
      `反馈场景 ${ctx.sceneId} · 书签 ${ctx.bookmarkId} · 已打开调参`,
      2600,
    );
  };

  const shareFeedbackPanel = createShareFeedbackPanel({
    container: document.getElementById("studio-share-feedback-panel"),
    desktop: opts.desktop,
    creatorSession: opts.creatorSession,
    getProjectSnapshot: opts.getProjectSnapshot,
    getShareRevision: opts.getShareRevision,
    onLocateFeedbackTarget: handleLocateFeedback,
    ...(opts.onQualificationDirty ? { onQualificationDirty: opts.onQualificationDirty } : {}),
    ...(opts.copyText ? { copyText: opts.copyText } : {}),
    ...(opts.showToast ? { showToast: opts.showToast } : {}),
  });

  void artRecipeSwitcher.loadCatalog();

  let lastSessionId: string | null = null;
  let lastAvailability = "";

  return {
    welcomeBrief: sharedBrief,
    composerBrief: sharedBrief,
    artRecipeSwitcher,
    feelAbPanel,
    shareFeedbackPanel,
    setActiveDraftOwner,
    getDraftStyle,
    setDraftStyle,
    clearDraftStyle,
    decorateComposerPrompt(prompt) {
      const owner = getCurrentProjectOwner();
      const style = owner ? getDraftStyle(owner) : sharedBrief.getSelectedRecipeFamily();
      return style ? sharedBrief.decoratePrompt(prompt) : prompt;
    },
    clearWelcomePromptStyle() {
      clearDraftStyle("home");
    },
    clearComposerPromptStyle() {
      const projectOwner = getCurrentProjectOwner();
      if (projectOwner) clearDraftStyle(projectOwner);
      else sharedBrief.clear();
    },
    syncProjectState(snap) {
      const nextSessionId = snap?.projectSessionId ?? null;
      if (nextSessionId !== lastSessionId) {
        const previousSessionId = lastSessionId;
        lastSessionId = nextSessionId;
        wasStageArtLive = isStageBindingLive();
        if (previousSessionId) draftStyles.delete(previousSessionId);
        if (activeDraftOwner !== "home") {
          setActiveDraftOwner(nextSessionId ?? "home", nextSessionId ? "composer" : "welcome");
        }
        feelAbPanel.reset();
        artRecipeSwitcher.reset();
        shareFeedbackPanel.reset();
      }
      artRecipeSwitcher.setVisibleForProject(Boolean(snap));
      feelAbPanel.render();
      shareFeedbackPanel.render();
    },
    renderAll() {
      wasStageArtLive = isStageBindingLive();
      artRecipeSwitcher.render();
      feelAbPanel.render();
      shareFeedbackPanel.render();
    },
    refreshLocale() {
      sharedBrief.refreshLocale();
      artRecipeSwitcher.refreshLocale();
    },
    syncEditAvailability() {
      const key = JSON.stringify([
        opts.creatorSession.canEditLive(),
        opts.stage.getBridgeMode(),
        opts.getShareRevision(),
        isStageBindingLive(),
      ]);
      if (key === lastAvailability) return;
      lastAvailability = key;
      this.renderAll();
    },
    dispose() {
      chatNewBtn?.removeEventListener("click", onChatNew);
      unsubscribeProjection?.();
      sharedBrief.dispose();
      artRecipeSwitcher.dispose();
      feelAbPanel.reset();
      shareFeedbackPanel.reset();
    },
  };
}
