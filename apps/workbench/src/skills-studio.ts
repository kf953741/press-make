import { SKILL_SLUG_PATTERN } from "@pressmake/protocol";
import type { WorkbenchAppContext } from "./app-context.js";
import { shouldSubmitComposerKeydown } from "./bridge-client.js";
import type { ProjectSkillSummary, StudioProjectSnapshot } from "./types.js";
import {
  applySkillCompletion,
  canWriteSkillDraft,
  createSkillMentionBlurGate,
  filterSkillsForQuery,
  findActiveSkillTrigger,
  isComposerImeActive,
  resolveSkillDraft,
  skillDraftKey,
  type ProjectSkillDraft,
} from "./workshop-helpers.js";

type SkillsStudioContext = Pick<WorkbenchAppContext,
  "desktop" | "dom" | "shell" | "state" | "turns"
>;

export function createSkillsStudio(context: SkillsStudioContext) {
  const { dom, desktop, shell, state } = context;

  const { project: projectState } = state;

  const localState = {
    skillDrafts: new Map<string, ProjectSkillDraft>(),
    imeComposing: false,
    projectSkills: [] as ProjectSkillSummary[],
    projectSkillsSeq: 0,
    projectSkillsSessionId: null as string | null,
    skillMentionOpen: false,
    skillMentionMatches: [] as ProjectSkillSummary[],
    skillMentionIndex: 0,
    skillsModalSelectedSlug: null as string | null,
    skillsModalCreatingNew: false,
    skillEditorDraft: null as ProjectSkillDraft | null,
    skillMutation: null as { projectSessionId: string } | null,
  };

  async function refreshProjectSkills(snap: StudioProjectSnapshot | null): Promise<void> {
    const seq = ++localState.projectSkillsSeq;
    if (!snap || !desktop.listProjectSkills) return;
    const sessionId = snap.projectSessionId;
    try {
      const res = await desktop.listProjectSkills({
        projectId: snap.project.projectId,
        projectSessionId: sessionId,
      });
      if (seq !== localState.projectSkillsSeq || projectState.snapshot?.projectSessionId !== sessionId) return;
      localState.projectSkillsSessionId = sessionId;
      localState.projectSkills = res.skills;
      if (document.activeElement === dom.composerInput && !localState.imeComposing) updateSkillMentionFromComposer();
      if (dom.skillsStudioModal.classList.contains("open")) renderSkillsStudioModal();
    } catch {
      // Keep this session's last catalog and its unsaved drafts if refreshing fails.
    }
  }

  const skillMentionBlur = createSkillMentionBlurGate(
    () => document.activeElement === dom.composerInput,
    closeSkillMentionPopover,
  );

  function resetProjectSkillContext(): void {
    ++localState.projectSkillsSeq;
    localState.projectSkillsSessionId = null;
    localState.projectSkills = [];
    localState.skillsModalSelectedSlug = null;
    localState.skillsModalCreatingNew = false;
    localState.skillEditorDraft = null;
    localState.skillMutation = null;
    closeSkillsStudioModal();
    closeSkillMentionPopover();
    renderSkillsStudioModal();
  }

  function closeSkillMentionPopover(): void {
    skillMentionBlur.cancel();
    localState.skillMentionOpen = false;
    localState.skillMentionMatches = [];
    localState.skillMentionIndex = 0;
    dom.skillMentionPopover?.classList.add("hidden");
  }

  function skillScopeLabel(scope: ProjectSkillSummary["scope"]): string {
    if (scope === "project") return "项目自定义";
    if (scope === "engine") return "引擎技能";
    return "工坊技能";
  }

  function renderSkillMentionPopover(): void {
    if (!localState.skillMentionOpen || localState.skillMentionMatches.length === 0) {
      dom.skillMentionPopover.classList.add("hidden");
      return;
    }
    dom.skillMentionPopover.classList.remove("hidden");
    dom.skillMentionList.innerHTML = "";
    const clampedIdx = Math.max(0, Math.min(localState.skillMentionMatches.length - 1, localState.skillMentionIndex));
    localState.skillMentionIndex = clampedIdx;
    localState.skillMentionMatches.forEach((skill, idx) => {
      const item = document.createElement("button");
      item.type = "button";
      item.role = "option";
      item.className = `skill-mention-item${idx === clampedIdx ? " active" : ""}`;
      item.setAttribute("aria-selected", idx === clampedIdx ? "true" : "false");
      const top = document.createElement("div");
      top.className = "skill-mention-top";
      const slugEl = document.createElement("span");
      slugEl.className = "skill-mention-slug";
      slugEl.textContent = `$${skill.slug}`;
      const badge = document.createElement("span");
      badge.className = "secret-badge";
      badge.textContent = skillScopeLabel(skill.scope);
      top.append(slugEl, badge);
      const desc = document.createElement("span");
      desc.className = "skill-mention-desc";
      desc.textContent = skill.description || skill.name;
      item.append(top, desc);
      item.addEventListener("mousedown", (e) => {
        e.preventDefault();
        insertSelectedSkillMention(skill.slug);
      });
      dom.skillMentionList.appendChild(item);
    });
  }

  function currentProjectSkills(): ProjectSkillSummary[] {
    return !projectState.projectSwitching && localState.projectSkillsSessionId === projectState.snapshot?.projectSessionId
      ? localState.projectSkills : [];
  }

  function liveSkillMention() {
    const { value, selectionStart, selectionEnd } = dom.composerInput;
    return selectionStart !== null && selectionStart === selectionEnd
      ? findActiveSkillTrigger(value, selectionStart) : null;
  }

  function insertSelectedSkillMention(slug: string, explicitInsert = false): boolean {
    const skills = currentProjectSkills();
    if (localState.imeComposing || !skills.some((skill) => skill.slug === slug)) return false;
    const trigger = liveSkillMention();
    if (!trigger) {
      if (!explicitInsert) return false;
      const cur = dom.composerInput.value;
      const prefix = cur && !/\s$/.test(cur) ? `${cur} ` : cur;
      dom.composerInput.value = `${prefix}$${slug} `;
      dom.composerInput.focus();
      dom.composerInput.setSelectionRange(dom.composerInput.value.length, dom.composerInput.value.length);
      closeSkillMentionPopover();
      return true;
    }
    if (!explicitInsert && !filterSkillsForQuery(skills, trigger.query).slice(0, 8).some((skill) => skill.slug === slug)) return false;
    const { nextText, nextCursor } = applySkillCompletion(dom.composerInput.value, trigger, slug);
    dom.composerInput.value = nextText;
    dom.composerInput.focus();
    dom.composerInput.setSelectionRange(nextCursor, nextCursor);
    closeSkillMentionPopover();
    return true;
  }

  function updateSkillMentionFromComposer(): void {
    const trigger = liveSkillMention();
    if (!trigger) {
      closeSkillMentionPopover();
      return;
    }
    const matches = filterSkillsForQuery(currentProjectSkills(), trigger.query).slice(0, 8);
    if (matches.length === 0) {
      closeSkillMentionPopover();
      return;
    }
    const previousSlug = localState.skillMentionMatches[localState.skillMentionIndex]?.slug;
    localState.skillMentionMatches = matches;
    localState.skillMentionOpen = true;
    localState.skillMentionIndex = Math.max(0, matches.findIndex((skill) => skill.slug === previousSlug));
    renderSkillMentionPopover();
  }

  function renderSkillsStudioModal(): void {
    dom.skillsStudioList.innerHTML = "";
    const snap = projectState.projectSwitching ? null : projectState.snapshot;
    const skills = currentProjectSkills();
    const creating = Boolean(snap && localState.skillsModalCreatingNew);
    const selectedSlug = creating ? null : localState.skillsModalSelectedSlug ?? skills[0]?.slug ?? null;
    const active = skills.find((skill) => skill.slug === selectedSlug);
    const draft = snap && (creating || selectedSlug)
      ? resolveSkillDraft(localState.skillDrafts, snap.projectSessionId, selectedSlug, active)
      : null;
    localState.skillEditorDraft = draft;
    localState.skillsModalSelectedSlug = draft?.loadedSlug ?? null;
    if (skills.length === 0) {
      const empty = document.createElement("div");
      empty.className = "agent-muted";
      empty.style.padding = "8px";
      empty.textContent = snap ? "当前项目暂无已加载技能，点右上角「+ 新建项目技能」创建。" : "请先打开或创建一个项目。";
      dom.skillsStudioList.appendChild(empty);
    }
    for (const s of skills) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `skills-list-item${!localState.skillsModalCreatingNew && localState.skillsModalSelectedSlug === s.slug ? " active" : ""}`;
      const top = document.createElement("div");
      top.className = "skill-mention-top";
      const slugEl = document.createElement("span");
      slugEl.className = "skill-mention-slug";
      slugEl.textContent = `$${s.slug}`;
      const badge = document.createElement("span");
      badge.className = "secret-badge";
      badge.textContent = skillScopeLabel(s.scope);
      top.append(slugEl, badge);
      const desc = document.createElement("span");
      desc.className = "skill-mention-desc";
      desc.textContent = s.description || s.name;
      btn.append(top, desc);
      btn.addEventListener("click", () => {
        if (!snap || projectState.projectSwitching || projectState.snapshot?.projectSessionId !== snap.projectSessionId) return;
        localState.skillsModalCreatingNew = false;
        localState.skillsModalSelectedSlug = s.slug;
        renderSkillsStudioModal();
      });
      dom.skillsStudioList.appendChild(btn);
    }

    const editable = canWriteSkillDraft(draft, snap?.projectSessionId, projectState.projectSwitching);
    const busy = localState.skillMutation?.projectSessionId === snap?.projectSessionId && Boolean(snap);
    dom.skillEditorScopeBadge.textContent = creating ? "新建项目技能" : active ? skillScopeLabel(active.scope) : "只读";
    dom.btnSkillInsertComposer.classList.toggle("hidden", !active || creating);
    dom.btnSkillDelete.classList.toggle("hidden", !active?.editable || !editable || creating);
    dom.btnSkillSave.classList.toggle("hidden", !editable);
    dom.btnSkillNew.disabled = !snap || busy;
    dom.btnSkillSave.disabled = busy || !editable;
    dom.btnSkillDelete.disabled = busy || !editable;

    dom.inpSkillSlug.readOnly = !creating || busy;
    dom.inpSkillName.readOnly = !editable || busy;
    dom.inpSkillDesc.readOnly = !editable || busy;
    dom.inpSkillBody.readOnly = !editable || busy;
    dom.inpSkillSlug.value = draft?.slug ?? "";
    dom.inpSkillName.value = draft?.name ?? "";
    dom.inpSkillDesc.value = draft?.description ?? "";
    dom.inpSkillBody.value = draft?.body ?? "";

    if (creating) {
      dom.skillEditorHint.textContent = "项目自定义技能保存在 .pressmake/skills/<slug>/SKILL.md，随时可用 $<slug> 显式调用";
    } else {
      dom.skillEditorHint.textContent = editable
        ? "可编辑项目自定义技能；修改保存后下次对话立即生效"
        : active ? "内置技能为只读；如需定制同名规则，可点击「+ 新建项目技能」用相同 slug 覆盖" : "";
    }
  }

  async function openSkillsStudioModal(): Promise<void> {
    closeSkillMentionPopover();
    const snap = projectState.snapshot;
    if (!snap || projectState.projectSwitching) {
      shell.showToast("请先打开或创建一个项目");
      return;
    }
    localState.skillsModalCreatingNew = false;
    dom.skillsStudioModal.classList.add("open");
    dom.skillsStudioModal.setAttribute("aria-hidden", "false");
    renderSkillsStudioModal();
    await refreshProjectSkills(snap);
  }

  function closeSkillsStudioModal(): void {
    dom.skillsStudioModal.classList.remove("open");
    dom.skillsStudioModal.setAttribute("aria-hidden", "true");
  }

  function captureSkillEditorDraft(): ProjectSkillDraft | null {
    const draft = localState.skillEditorDraft;
    if (!canWriteSkillDraft(draft, projectState.snapshot?.projectSessionId, projectState.projectSwitching) || localState.skillMutation ||
        !dom.skillsStudioModal.classList.contains("open")) return null;
    const edited = {
      ...draft,
      slug: draft.loadedSlug ?? dom.inpSkillSlug.value,
      // Text inputs display a single line. Keep the original YAML scalar if the displayed value was untouched.
      name: dom.inpSkillName.value === draft.name.replace(/[\r\n]/g, "") ? draft.name : dom.inpSkillName.value,
      description: dom.inpSkillDesc.value === draft.description.replace(/[\r\n]/g, "")
        ? draft.description : dom.inpSkillDesc.value,
      body: dom.inpSkillBody.value,
    };
    localState.skillEditorDraft = edited;
    localState.skillDrafts.set(skillDraftKey(draft.projectSessionId, draft.loadedSlug), edited);
    return edited;
  }

  async function handleSaveProjectSkillFromModal(): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || !desktop.saveProjectSkill) return;
    const draft = captureSkillEditorDraft();
    if (!draft) return;
    const slug = draft.slug.trim().toLowerCase();
    const name = draft.name.trim() || slug;
    const description = draft.description.trim();
    const body = draft.body.trim();
    if (!SKILL_SLUG_PATTERN.test(slug)) {
      shell.showToast("技能短名需为 2-48 位小写字母、数字或短横线，且至少含一个字母（如 boss-waves）", 3600);
      return;
    }
    if (!body) {
      shell.showToast("请填写技能规范正文（Markdown）");
      return;
    }
    const sessionId = draft.projectSessionId;
    const mutation = { projectSessionId: sessionId };
    const isCurrent = () => localState.skillMutation === mutation &&
      !projectState.projectSwitching && projectState.snapshot?.projectSessionId === sessionId;
    localState.skillMutation = mutation;
    renderSkillsStudioModal();
    try {
      const res = await desktop.saveProjectSkill({
        projectId: snap.project.projectId,
        projectSessionId: sessionId,
        slug,
        name,
        description,
        body,
        expectedSha256Hex: draft.expectedSha256Hex!,
      });
      if (!isCurrent()) return;
      ++localState.projectSkillsSeq;
      localState.projectSkillsSessionId = sessionId;
      localState.projectSkills = [res.skill, ...localState.projectSkills.filter((skill) => skill.slug !== res.skill.slug)];
      localState.skillDrafts.delete(skillDraftKey(sessionId, draft.loadedSlug));
      if (localState.skillEditorDraft === draft) {
        localState.skillsModalCreatingNew = false;
        localState.skillsModalSelectedSlug = res.skill.slug;
      }
      await refreshProjectSkills(snap);
      if (isCurrent()) shell.showToast(`已保存项目技能 $${res.skill.slug}`);
    } catch (err) {
      if (isCurrent()) shell.showToast(`保存技能失败：${err instanceof Error ? err.message : String(err)}`, 4000);
    } finally {
      if (isCurrent()) {
        localState.skillMutation = null;
        renderSkillsStudioModal();
      }
    }
  }

  async function handleDeleteProjectSkillFromModal(): Promise<void> {
    const snap = projectState.snapshot;
    const draft = localState.skillEditorDraft;
    if (!snap || !desktop.deleteProjectSkill || localState.skillMutation || !dom.skillsStudioModal.classList.contains("open") ||
        !canWriteSkillDraft(draft, snap.projectSessionId, projectState.projectSwitching) || !draft.loadedSlug ||
        draft.loadedSlug !== localState.skillsModalSelectedSlug) return;
    const slug = draft.loadedSlug;
    const sessionId = draft.projectSessionId;
    const mutation = { projectSessionId: sessionId };
    const isCurrent = () => localState.skillMutation === mutation &&
      !projectState.projectSwitching && projectState.snapshot?.projectSessionId === sessionId;
    localState.skillMutation = mutation;
    renderSkillsStudioModal();
    try {
      await desktop.deleteProjectSkill({
        projectId: snap.project.projectId,
        projectSessionId: sessionId,
        slug,
      });
      if (!isCurrent()) return;
      ++localState.projectSkillsSeq;
      localState.projectSkills = localState.projectSkills.filter((skill) => skill.slug !== slug);
      localState.skillDrafts.delete(skillDraftKey(sessionId, slug));
      if (localState.skillsModalSelectedSlug === slug) localState.skillsModalSelectedSlug = null;
      await refreshProjectSkills(snap);
      if (isCurrent()) shell.showToast(`已删除项目技能 $${slug}`);
    } catch (err) {
      if (isCurrent()) shell.showToast(`删除技能失败：${err instanceof Error ? err.message : String(err)}`, 4000);
    } finally {
      if (isCurrent()) {
        localState.skillMutation = null;
        renderSkillsStudioModal();
      }
    }
  }

  function bindEvents(): void {
    // Strict IME composition hygiene for Chinese / Japanese / Korean input methods
    dom.composerInput.addEventListener("compositionstart", () => {
      localState.imeComposing = true;
      closeSkillMentionPopover();
    });
    dom.composerInput.addEventListener("compositionend", () => {
      localState.imeComposing = false;
      updateSkillMentionFromComposer();
    });
    const updateFocusedSkillMention = () => {
      if (document.activeElement === dom.composerInput && !localState.imeComposing) updateSkillMentionFromComposer();
    };
    dom.composerInput.addEventListener("input", updateFocusedSkillMention);
    dom.composerInput.addEventListener("click", updateFocusedSkillMention);
    dom.composerInput.addEventListener("keyup", (ev) => {
      if (ev.key !== "Escape" && !isComposerImeActive({
        isComposing: ev.isComposing, keyCode: ev.keyCode, imeComposingState: localState.imeComposing,
      })) updateFocusedSkillMention();
    });
    document.addEventListener("selectionchange", updateFocusedSkillMention);
    dom.composerInput.addEventListener("selectionchange", updateFocusedSkillMention);
    dom.composerInput.addEventListener("focus", () => {
      skillMentionBlur.cancel();
      updateFocusedSkillMention();
    });
    dom.composerInput.addEventListener("blur", skillMentionBlur.schedule);
    dom.composerInput.addEventListener("keydown", (ev) => {
      const keyboard = {
        key: ev.key,
        shiftKey: ev.shiftKey,
        isComposing: ev.isComposing,
        keyCode: ev.keyCode,
        imeComposingState: localState.imeComposing,
      };
      if (isComposerImeActive(keyboard)) return;
      if (localState.skillMentionOpen && ["ArrowDown", "ArrowUp", "Enter", "Tab"].includes(ev.key)) {
        updateSkillMentionFromComposer();
      }
      if (localState.skillMentionOpen) {
        if (ev.key === "ArrowDown") {
          ev.preventDefault();
          localState.skillMentionIndex = (localState.skillMentionIndex + 1) % localState.skillMentionMatches.length;
          renderSkillMentionPopover();
          return;
        }
        if (ev.key === "ArrowUp") {
          ev.preventDefault();
          localState.skillMentionIndex =
            (localState.skillMentionIndex - 1 + localState.skillMentionMatches.length) % localState.skillMentionMatches.length;
          renderSkillMentionPopover();
          return;
        }
        if (ev.key === "Escape") {
          ev.preventDefault();
          closeSkillMentionPopover();
          return;
        }
        if ((ev.key === "Enter" && !ev.shiftKey) || ev.key === "Tab") {
          const picked = localState.skillMentionMatches[localState.skillMentionIndex];
          if (picked && insertSelectedSkillMention(picked.slug)) {
            ev.preventDefault();
            return;
          }
        }
      }
      if (shouldSubmitComposerKeydown(keyboard)) {
        ev.preventDefault();
        closeSkillMentionPopover();
        void context.turns.handleComposerSubmit();
      }
    });
    dom.btnComposerSkills.addEventListener("click", () => void openSkillsStudioModal());
    dom.btnMentionManageSkills.addEventListener("mousedown", (e) => {
      e.preventDefault();
      void openSkillsStudioModal();
    });
    dom.btnCloseSkillsModal.addEventListener("click", () => closeSkillsStudioModal());
    dom.skillsStudioModal.addEventListener("click", (e) => {
      if (e.target === dom.skillsStudioModal) closeSkillsStudioModal();
    });
    dom.btnSkillNew.addEventListener("click", () => {
      if (!projectState.snapshot || projectState.projectSwitching || localState.skillMutation) return;
      localState.skillsModalCreatingNew = true;
      renderSkillsStudioModal();
      dom.inpSkillSlug.focus();
    });
    dom.btnSkillInsertComposer.addEventListener("click", () => {
      if (!localState.skillsModalSelectedSlug) return;
      const slug = localState.skillsModalSelectedSlug;
      closeSkillsStudioModal();
      insertSelectedSkillMention(slug, true);
    });
    for (const field of [dom.inpSkillSlug, dom.inpSkillName, dom.inpSkillDesc, dom.inpSkillBody]) {
      field.addEventListener("input", captureSkillEditorDraft);
    }
    dom.btnSkillSave.addEventListener("click", () => void handleSaveProjectSkillFromModal());
    dom.btnSkillDelete.addEventListener("click", () => void handleDeleteProjectSkillFromModal());
  }

  function clearProjectSkillDrafts(): void {
    localState.skillDrafts.clear();
  }

  return {
    clearProjectSkillDrafts,
    bindEvents,
    closeSkillMentionPopover,
    closeSkillsStudioModal,
    refreshProjectSkills,
    resetProjectSkillContext,
  };
}
