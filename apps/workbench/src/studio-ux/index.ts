import type { ProjectedStageObject, PressMakeDesktopBridge, StudioProjectSnapshot } from "../types.js";
import type { ArtRecipeFamilyId } from "@pressmake/protocol";
import type { CreatorSessionClient } from "../session/creator-session-client.js";
import type { StageObjectInspectorPanel } from "../session/object-inspector.js";
import type { SingleStageController } from "../stage-controller.js";
import { createArtRecipeSwitcher, type ArtRecipeSwitcherPanel } from "./art-recipe-switcher.js";
import { ART_RECIPE_SHORT_NAMES, createFastBriefBar, type FastBriefBarController } from "./fast-brief-bar.js";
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
  readonly getShareRevision: () => number | null;
  readonly getEffectiveParamValue: (key: string, fallback: number | boolean) => number | boolean;
  readonly setActiveTab: (tab: "game" | "tuning" | "assets") => void;
  readonly closePublishModals: () => void;
  readonly onStatusChange: () => void;
  readonly onQualificationDirty?: () => void;
  readonly copyText?: (text: string) => Promise<void> | void;
  readonly showToast?: (msg: string, durationMs?: number) => void;
}

export interface StudioUxCoordinator {
  readonly welcomeBrief: FastBriefBarController;
  readonly composerBrief: FastBriefBarController;
  readonly artRecipeSwitcher: ArtRecipeSwitcherPanel;
  readonly feelAbPanel: FeelABPanel;
  readonly shareFeedbackPanel: ShareFeedbackPanel;
  syncProjectState(snap: StudioProjectSnapshot | null): void;
  renderAll(): void;
  syncEditAvailability(): void;
  dispose(): void;
}

export function createStudioUxCoordinator(
  opts: StudioUxCoordinatorOptions,
): StudioUxCoordinator {
  const welcomeInput = document.getElementById("inp-welcome-hero-idea") as HTMLInputElement | null;
  const composerInputEl = document.getElementById("composer-input") as HTMLTextAreaElement | null;
  function applyBriefPreference(input: HTMLInputElement | HTMLTextAreaElement | null, family: ArtRecipeFamilyId): void {
    if (!input || input.disabled || input.readOnly) return;
    const cue = "视觉偏好：";
    const value = input.value.trim().replace(/(?:\n|；)视觉偏好：[^\n；。]+。$/, "");
    const next = value + "；" + cue + ART_RECIPE_SHORT_NAMES[family] + "。";
    if (input.maxLength > 0 && next.length > input.maxLength) return;
    input.value = next;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  const welcomeBrief = createFastBriefBar({
    container: document.getElementById("welcome-fast-brief-bar"),
    inputEl: welcomeInput,
    desktop: opts.desktop,
    onSelectRecipeFamily: (family) => applyBriefPreference(welcomeInput, family),
  });

  const composerBrief = createFastBriefBar({
    container: document.getElementById("composer-fast-brief-bar"),
    inputEl: composerInputEl,
    desktop: opts.desktop,
    onSelectRecipeFamily: (family) => applyBriefPreference(composerInputEl, family),
  });

  const welcomeFormEl = document.getElementById("welcome-hero-form");
  const onWelcomeSubmit = () => welcomeBrief.clear();
  welcomeFormEl?.addEventListener("submit", onWelcomeSubmit);

  const composerSendBtn = document.getElementById("btn-composer-send");
  const onComposerSend = () => composerBrief.clear();
  composerSendBtn?.addEventListener("click", onComposerSend);

  const chatNewBtn = document.getElementById("btn-chat-new");
  chatNewBtn?.addEventListener("click", onComposerSend);

  const onComposerKeydown = (ev: KeyboardEvent) => {
    if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
      queueMicrotask(() => composerBrief.syncWithInput());
    }
  };
  composerInputEl?.addEventListener("keydown", onComposerKeydown);

  const artRecipeSwitcher = createArtRecipeSwitcher({
    container: document.getElementById("stage-art-recipe-bar"),
    desktop: opts.desktop,
    creatorSession: opts.creatorSession,
    stage: opts.stage,
    isStageBindingLive: () => Boolean(opts.stage.getLastProjection()?.objects.some((object) =>
      object.objectId === "world-art-recipe" &&
      object.editableProps?.some((spec) => spec.key === "artRecipeId"))),
    getProjectSnapshot: opts.getProjectSnapshot,
    onApplied: () => opts.onStatusChange(),
    ...(opts.showToast ? { showToast: opts.showToast } : {}),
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
    welcomeBrief,
    composerBrief,
    artRecipeSwitcher,
    feelAbPanel,
    shareFeedbackPanel,
    syncProjectState(snap) {
      const nextSessionId = snap?.projectSessionId ?? null;
      if (nextSessionId !== lastSessionId) {
        lastSessionId = nextSessionId;
        welcomeBrief.clear();
        composerBrief.clear();
        feelAbPanel.reset();
        artRecipeSwitcher.reset();
        shareFeedbackPanel.reset();
      } else {
        welcomeBrief.syncWithInput();
        composerBrief.syncWithInput();
      }
      artRecipeSwitcher.setVisibleForProject(Boolean(snap));
      feelAbPanel.render();
      shareFeedbackPanel.render();
    },
    renderAll() {
      artRecipeSwitcher.render();
      feelAbPanel.render();
      shareFeedbackPanel.render();
    },
    syncEditAvailability() {
      const key = JSON.stringify([
        opts.creatorSession.canEditLive(),
        opts.stage.getBridgeMode(),
        opts.getShareRevision(),
      ]);
      if (key === lastAvailability) return;
      lastAvailability = key;
      this.renderAll();
    },
    dispose() {
      welcomeFormEl?.removeEventListener("submit", onWelcomeSubmit);
      composerSendBtn?.removeEventListener("click", onComposerSend);
      chatNewBtn?.removeEventListener("click", onComposerSend);
      composerInputEl?.removeEventListener("keydown", onComposerKeydown);
      welcomeBrief.dispose();
      composerBrief.dispose();
      artRecipeSwitcher.dispose();
      feelAbPanel.reset();
      shareFeedbackPanel.reset();
    },
  };
}
