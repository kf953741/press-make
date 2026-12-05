import type {
  EditCommandTarget,
  EditPatchValue,
  EditablePropGroup,
  EditablePropSpec,
} from "@pressmake/protocol";
import type { ProjectedStageObject } from "../types.js";
import type { CreatorSessionClient } from "./creator-session-client.js";

export interface StageObjectInspectorOptions {
  readonly container: HTMLElement | null;
  readonly creatorSession: CreatorSessionClient;
  readonly onStatusChange?: () => void;
  readonly onPromoteVersion?: () => void;
  readonly showToast?: (msg: string, durationMs?: number) => void;
}

const GROUP_LABELS: Record<EditablePropGroup, string> = {
  material: "材质",
  transform: "变换",
  camera: "镜头",
  prop: "属性",
};

function targetForProp(entityId: string, prop: EditablePropSpec): EditCommandTarget {
  if (prop.group === "camera") return { kind: "camera", entityId };
  if (prop.group === "material") return { kind: "material", entityId };
  if (prop.group === "transform") return { kind: "transform", entityId };
  return { kind: "entity_prop", entityId };
}

/**
 * Direct-manipulation floating property inspector for the currently selected stage object.
 * Consumes `stage-bridge` declared `editableProps` and dispatches every change through
 * the unified `CreatorSessionClient` (`EditCommand` + Stage ACK).
 */
export class StageObjectInspectorPanel {
  private currentObject: ProjectedStageObject | null = null;
  private dragSeq = 0;
  private readonly activeCoalesceKeys = new Map<string, string>();
  private ackText = "";

  constructor(private readonly opts: StageObjectInspectorOptions) {
    this.opts.creatorSession.subscribe(() => {
      if (this.currentObject) {
        this.render(this.currentObject);
      }
    });
  }

  private getEffectiveProps(obj: ProjectedStageObject): Record<string, EditPatchValue> {
    const docEntity = this.opts.creatorSession
      .getSnapshot()
      ?.documentView.entities.find((e) => e.entityId === obj.objectId);
    return {
      ...(obj.props ?? {}),
      ...(docEntity?.props ?? {}),
    };
  }

  private getEditableSpecs(obj: ProjectedStageObject): EditablePropSpec[] {
    if (obj.editableProps && obj.editableProps.length > 0) {
      return obj.editableProps;
    }
    const docEntity = this.opts.creatorSession
      .getSnapshot()
      ?.documentView.entities.find((e) => e.entityId === obj.objectId);
    return docEntity?.editableProps ?? [];
  }

  private nextCoalesceKey(entityId: string, propKey: string): string {
    const mapKey = `${entityId}:${propKey}`;
    let key = this.activeCoalesceKeys.get(mapKey);
    if (!key) {
      key = `inspector:${entityId}:${propKey}:${++this.dragSeq}`;
      this.activeCoalesceKeys.set(mapKey, key);
    }
    return key;
  }

  private clearCoalesceKey(entityId: string, propKey: string): void {
    this.activeCoalesceKeys.delete(`${entityId}:${propKey}`);
  }

  render(obj: ProjectedStageObject | null): void {
    const sameObject = this.currentObject?.objectId === obj?.objectId;
    this.currentObject = obj;
    const root = this.opts.container;
    if (!root) return;
    const focused = document.activeElement;
    if (sameObject && obj && focused instanceof HTMLInputElement && root.contains(focused) &&
        (focused.type === "range" || focused.type === "color")) return;

    if (!obj) {
      root.classList.add("hidden");
      root.innerHTML = "";
      this.ackText = "";
      return;
    }

    const specs = this.getEditableSpecs(obj);
    if (specs.length === 0) {
      root.classList.add("hidden");
      root.innerHTML = "";
      return;
    }

    const values = this.getEffectiveProps(obj);
    const snap = this.opts.creatorSession.getSnapshot();
    root.classList.remove("hidden");
    root.innerHTML = "";

    const header = document.createElement("div");
    header.className = "pm-obj-inspector-head";
    const titleWrap = document.createElement("div");
    titleWrap.className = "pm-obj-inspector-title";
    titleWrap.textContent = `${obj.label} · 实时属性`;
    const actionsWrap = document.createElement("div");
    actionsWrap.className = "pm-obj-inspector-actions";

    const undoBtn = document.createElement("button");
    undoBtn.type = "button";
    undoBtn.className = "pm-obj-inspector-btn";
    undoBtn.textContent = "撤销";
    undoBtn.disabled = !snap?.canUndo;
    undoBtn.addEventListener("click", () => {
      void this.opts.creatorSession.undo().then((out) => {
        if (out.ok) {
          this.ackText = `已撤销 · r${out.snapshot?.documentRevision ?? 0}`;
          this.opts.onStatusChange?.();
        }
      });
    });

    const redoBtn = document.createElement("button");
    redoBtn.type = "button";
    redoBtn.className = "pm-obj-inspector-btn";
    redoBtn.textContent = "重做";
    redoBtn.disabled = !snap?.canRedo;
    redoBtn.addEventListener("click", () => {
      void this.opts.creatorSession.redo().then((out) => {
        if (out.ok) {
          this.ackText = `已重做 · r${out.snapshot?.documentRevision ?? 0}`;
          this.opts.onStatusChange?.();
        }
      });
    });

    actionsWrap.append(undoBtn, redoBtn);
    header.append(titleWrap, actionsWrap);
    root.appendChild(header);

    const body = document.createElement("div");
    body.className = "pm-obj-inspector-body";

    for (const spec of specs) {
      const row = document.createElement("label");
      row.className = "pm-obj-inspector-row";
      row.dataset.propKey = spec.key;

      const labelMeta = document.createElement("div");
      labelMeta.className = "pm-obj-inspector-label";
      const groupTag = GROUP_LABELS[spec.group ?? "prop"];
      const nameSpan = document.createElement("span");
      nameSpan.textContent = spec.label ?? spec.key;
      const badge = document.createElement("span");
      badge.className = "pm-obj-inspector-group";
      badge.textContent = spec.applyPolicy === "next_restart" ? `${groupTag} · 下局` : groupTag;
      labelMeta.append(nameSpan, badge);
      row.appendChild(labelMeta);

      const curVal = values[spec.key] ?? spec.defaultValue;

      const dispatchChange = async (nextVal: EditPatchValue, coalesceKey?: string) => {
        const outcome = await this.opts.creatorSession.dispatchEdit({
          target: targetForProp(obj.objectId, spec),
          patch: { [spec.key]: nextVal },
          source: "inspector",
          applyPolicy: spec.applyPolicy,
          ...(coalesceKey ? { coalesceKey } : {}),
          label: `${obj.label}.${spec.label ?? spec.key}`,
        });
        if (outcome.ok) {
          const rev = outcome.result?.documentRevision ?? 0;
          this.ackText = outcome.stageAck?.ok
            ? `舞台已确认 r${outcome.stageAck.appliedRevision}`
            : outcome.result?.applyPolicy === "next_restart"
              ? `已保存草稿 r${rev}（下局生效）`
              : `已保存草稿 r${rev}`;
          this.opts.onStatusChange?.();
        } else if (outcome.reason) {
          this.opts.showToast?.(`属性更新被拒绝：${outcome.reason}`, 2400);
        }
      };

      if (spec.type === "color") {
        const controlWrap = document.createElement("div");
        controlWrap.className = "pm-obj-inspector-control";
        const input = document.createElement("input");
        input.type = "color";
        input.className = "pm-obj-inspector-color";
        input.value = typeof curVal === "string" && /^#[0-9a-f]{6}$/i.test(curVal) ? curVal : "#38bdf8";
        const hexSpan = document.createElement("span");
        hexSpan.className = "pm-obj-inspector-val";
        hexSpan.textContent = input.value;
        input.addEventListener("input", () => {
          hexSpan.textContent = input.value;
          void dispatchChange(input.value, this.nextCoalesceKey(obj.objectId, spec.key));
        });
        input.addEventListener("change", () => {
          this.clearCoalesceKey(obj.objectId, spec.key);
        });
        controlWrap.append(input, hexSpan);
        row.appendChild(controlWrap);
      } else if (spec.type === "boolean") {
        const input = document.createElement("input");
        input.type = "checkbox";
        input.checked = Boolean(curVal);
        input.addEventListener("change", () => {
          void dispatchChange(input.checked);
        });
        row.appendChild(input);
      } else if (spec.type === "string" && spec.options && spec.options.length > 0) {
        const select = document.createElement("select");
        select.className = "pm-obj-inspector-select";
        for (const opt of spec.options) {
          const elOpt = document.createElement("option");
          elOpt.value = opt;
          elOpt.textContent = opt;
          if (String(curVal ?? "") === opt) elOpt.selected = true;
          select.appendChild(elOpt);
        }
        select.addEventListener("change", () => {
          void dispatchChange(select.value);
        });
        row.appendChild(select);
      } else if (spec.type === "number") {
        const controlWrap = document.createElement("div");
        controlWrap.className = "pm-obj-inspector-control";
        const input = document.createElement("input");
        input.type = "range";
        input.className = "pm-obj-inspector-range";
        input.min = String(spec.min ?? 0);
        input.max = String(spec.max ?? 10);
        input.step = String(spec.step ?? 0.1);
        const numVal = typeof curVal === "number" && Number.isFinite(curVal) ? curVal : (spec.min ?? 0);
        input.value = String(numVal);
        const valSpan = document.createElement("span");
        valSpan.className = "pm-obj-inspector-val";
        valSpan.textContent = `${numVal}${spec.unit ?? ""}`;
        input.addEventListener("input", () => {
          const nextNum = Number(input.value);
          valSpan.textContent = `${nextNum}${spec.unit ?? ""}`;
          void dispatchChange(nextNum, this.nextCoalesceKey(obj.objectId, spec.key));
        });
        input.addEventListener("change", () => {
          this.clearCoalesceKey(obj.objectId, spec.key);
        });
        input.addEventListener("pointerup", () => {
          this.clearCoalesceKey(obj.objectId, spec.key);
        });
        controlWrap.append(input, valSpan);
        row.appendChild(controlWrap);
      }

      body.appendChild(row);
    }

    root.appendChild(body);

    const footer = document.createElement("div");
    footer.className = "pm-obj-inspector-foot";
    const statusLine = document.createElement("div");
    statusLine.className = "pm-obj-inspector-status";
    statusLine.textContent =
      this.ackText ||
      (snap
        ? snap.dirty
          ? `草稿已自动落盘 r${snap.documentRevision} · 舞台 ACK r${snap.lastStageAckRevision}`
          : `已同步 r${snap.documentRevision} · 舞台 ACK r${snap.lastStageAckRevision}`
        : "实时直操（无需重建代码）");
    footer.appendChild(statusLine);

    if (snap && (snap.dirty || this.opts.creatorSession.hasEntityOverlayChanges())) {
      const saveRow = document.createElement("div");
      saveRow.className = "pm-obj-inspector-save-row";

      const draftBtn = document.createElement("button");
      draftBtn.type = "button";
      draftBtn.className = "pm-obj-inspector-btn";
      draftBtn.textContent = "保存草稿快照";
      draftBtn.addEventListener("click", () => {
        draftBtn.disabled = true;
        void this.opts.creatorSession
          .createCheckpoint({ label: `${obj.label} 草稿快照`, promoteToRevision: false })
          .then((res) => {
            if (res?.ok) {
              this.ackText = `草稿快照已保存 (${res.checkpointId?.slice(0, 12) ?? "CAS"})`;
              this.opts.showToast?.("已保存本地草稿快照（无需重编）", 2200);
              this.opts.onStatusChange?.();
            } else if (res?.reason) {
              this.opts.showToast?.(`草稿快照失败：${res.reason}`, 2600);
            }
          })
          .finally(() => {
            draftBtn.disabled = false;
          });
      });

      const promoteBtn = document.createElement("button");
      promoteBtn.type = "button";
      promoteBtn.className = "pm-obj-inspector-btn pm-obj-inspector-btn-primary";
      promoteBtn.textContent = "保存为正式版本";
      promoteBtn.disabled = !this.opts.onPromoteVersion;
      promoteBtn.addEventListener("click", () => {
        this.opts.onPromoteVersion?.();
      });

      saveRow.append(draftBtn, promoteBtn);
      footer.appendChild(saveRow);
    }
    root.appendChild(footer);
  }
}
