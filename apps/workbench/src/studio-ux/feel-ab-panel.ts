import { isOnTuningStepGrid, type TuningParamSpec } from "@pressmake/protocol";
import type { CreatorSessionClient } from "../session/creator-session-client.js";
import type {
  FeelABReplayResponse,
  PressMakeDesktopBridge,
  StudioProjectSnapshot,
} from "../types.js";

export interface FeelBookmarkOption {
  readonly id: string;
  readonly label: string;
  readonly pack: "action-driving" | "tactile-object-studio" | "rule-puzzle-mechanics";
}

export const FEEL_BOOKMARK_OPTIONS: readonly FeelBookmarkOption[] = [
  { id: "bm-core-action", label: "核心动作主片段", pack: "action-driving" },
  { id: "bm-corner-drift", label: "弯道漂移与镜头阻尼", pack: "action-driving" },
  { id: "bm-brake-recovery", label: "高速制动与回正", pack: "action-driving" },
  { id: "bm-orbit-settle", label: "展台拖拽阻尼收敛", pack: "tactile-object-studio" },
  { id: "bm-mechanism-recover", label: "机关啮合与卡死恢复", pack: "rule-puzzle-mechanics" },
];

export interface FeelABPanelOptions {
  readonly container: HTMLElement | null;
  readonly desktop: Pick<PressMakeDesktopBridge, "runFeelABReplay">;
  readonly creatorSession: CreatorSessionClient;
  readonly getProjectSnapshot: () => StudioProjectSnapshot | null;
  readonly getEffectiveParamValue?: (key: string, fallback: number | boolean) => number | boolean;
  readonly onAdopted?: (key: string, value: number) => void;
  readonly showToast?: (msg: string, durationMs?: number) => void;
}

function suggestVariantB(spec: Extract<TuningParamSpec, { type: "number" }>, valA: number): number {
  const span = spec.max - spec.min;
  const step = spec.step > 0 ? spec.step : 0.1;
  const delta = Math.max(step, Math.round((span * 0.18) / step) * step);
  const candidate = valA + delta <= spec.max ? valA + delta : valA - delta;
  const clamped = Math.max(spec.min, Math.min(spec.max, candidate));
  return Number(clamped.toFixed(4));
}

export class FeelABPanel {
  private selectedBookmarkId = "bm-core-action";
  private selectedParamKey: string | null = null;
  private variantBValue: number | null = null;
  private lastResult: FeelABReplayResponse | null = null;
  private busy = false;
  private generation = 0;
  private comparisonBasis: {
    sessionId: string;
    epoch: number;
    revision: number;
    key: string;
    a: number;
    b: number;
  } | null = null;
  private errorText = "";

  constructor(private readonly opts: FeelABPanelOptions) {}

  private getNumericSpecs(): Array<Extract<TuningParamSpec, { type: "number" }>> {
    const sessionSpecs = this.opts.creatorSession.getSnapshot()?.documentView.specs;
    const projectSpecs = this.opts.getProjectSnapshot()?.config?.specs;
    const specs = sessionSpecs && sessionSpecs.length > 0 ? sessionSpecs : projectSpecs ?? [];
    return specs.filter(
      (s): s is Extract<TuningParamSpec, { type: "number" }> => s.type === "number",
    );
  }

  private getCurrentValue(spec: Extract<TuningParamSpec, { type: "number" }>): number {
    if (this.opts.getEffectiveParamValue) {
      const val = this.opts.getEffectiveParamValue(spec.key, spec.defaultValue);
      if (typeof val === "number" && Number.isFinite(val)) return val;
    }
    const snapVal = this.opts.creatorSession.getEffectiveParamValue(spec.key, spec.defaultValue);
    if (typeof snapVal === "number" && Number.isFinite(snapVal)) return snapVal;
    const cfgVal = this.opts.getProjectSnapshot()?.config?.values?.[spec.key];
    return typeof cfgVal === "number" && Number.isFinite(cfgVal) ? cfgVal : spec.defaultValue;
  }

  getLastResult(): FeelABReplayResponse | null {
    return this.lastResult;
  }

  reset(): void {
    this.generation += 1;
    this.busy = false;
    this.selectedBookmarkId = "bm-core-action";
    this.comparisonBasis = null;
    this.selectedParamKey = null;
    this.variantBValue = null;
    this.lastResult = null;
    this.errorText = "";
    this.render();
  }

  async runComparison(): Promise<FeelABReplayResponse | null> {
    const projectSnap = this.opts.getProjectSnapshot();
    const specs = this.getNumericSpecs();
    const session = this.opts.creatorSession.getSnapshot();
    if (!projectSnap || session?.projectSessionId !== projectSnap.projectSessionId ||
        !this.opts.creatorSession.canEditLive() || specs.length === 0 || this.busy) return null;
    const spec = specs.find((s) => s.key === this.selectedParamKey) ?? specs[0]!;
    const valA = this.getCurrentValue(spec);
    const valB = this.variantBValue;
    if (valB === null || !isOnTuningStepGrid(valB, spec.min, spec.max, spec.step)) {
      this.errorText = "请按参数步长输入有效的 B 组值。";
      this.render();
      return null;
    }

    if (typeof this.opts.desktop.runFeelABReplay !== "function") {
      this.errorText = "当前运行环境暂未接入无墙钟手感重放通道";
      this.render();
      return null;
    }

    const generation = ++this.generation;
    const current = () => generation === this.generation &&
      this.opts.getProjectSnapshot()?.projectSessionId === projectSnap.projectSessionId;
    const bookmark = this.selectedBookmarkId;
    this.busy = true;
    this.lastResult = null;
    this.comparisonBasis = null;
    this.errorText = "";
    this.render();
    try {
      const res = await this.opts.desktop.runFeelABReplay({
        projectId: projectSnap.project.projectId,
        projectSessionId: projectSnap.projectSessionId,
        bookmarkId: bookmark,
        variantA: { [spec.key]: valA },
        variantB: { [spec.key]: valB },
      });
      const latest = this.opts.creatorSession.getSnapshot();
      if (!current() || !this.opts.creatorSession.canEditLive() ||
          latest?.projectSessionEpoch !== session.projectSessionEpoch ||
          latest.documentRevision !== session.documentRevision ||
          this.getCurrentValue(spec) !== valA || this.variantBValue !== valB ||
          res.projectId !== projectSnap.project.projectId || res.bookmarkId !== bookmark ||
          res.variantA[spec.key] !== valA || res.variantB[spec.key] !== valB) return null;
      this.comparisonBasis = {
        sessionId: projectSnap.projectSessionId,
        epoch: session.projectSessionEpoch,
        revision: session.documentRevision,
        key: spec.key,
        a: valA,
        b: valB,
      };
      this.lastResult = res;
      this.render();
      return res;
    } catch (err) {
      if (current()) this.errorText = err instanceof Error ? err.message : String(err);
      this.render();
      return null;
    } finally {
      if (current()) {
        this.busy = false;
        this.render();
      }
    }
  }

  private currentComparison() {
    const basis = this.comparisonBasis;
    const session = this.opts.creatorSession.getSnapshot();
    const spec = this.getNumericSpecs().find((item) => item.key === basis?.key);
    if (!basis || !spec || !this.lastResult || !this.opts.creatorSession.canEditLive() ||
        session?.projectSessionId !== basis.sessionId || session.projectSessionEpoch !== basis.epoch ||
        session.documentRevision !== basis.revision ||
        this.lastResult.bookmarkId !== this.selectedBookmarkId || basis.key !== this.selectedParamKey ||
        this.getCurrentValue(spec) !== basis.a || this.variantBValue !== basis.b) return null;
    return { basis, spec };
  }

  async adoptVariantB(): Promise<boolean> {
    const comparison = this.currentComparison();
    if (this.busy || !comparison) return false;
    const { basis, spec } = comparison;
    this.busy = true;
    this.render();
    const generation = this.generation;
    const outcome = await this.opts.creatorSession.dispatchEdit({
      target: { kind: "param", key: basis.key },
      patch: { [basis.key]: basis.b },
      source: "slider",
      applyPolicy: "live",
      projectSessionEpoch: basis.epoch,
      expectedDocumentRevision: basis.revision,
      label: "采用手感 A/B 对比参数",
    });
    if (generation !== this.generation ||
        this.opts.getProjectSnapshot()?.projectSessionId !== basis.sessionId) return false;
    this.busy = false;
    if (!outcome.ok) {
      this.errorText = outcome.reason ?? "采用参数被拒绝";
      this.render();
      return false;
    }
    this.lastResult = null;
    this.comparisonBasis = null;
    this.opts.onAdopted?.(spec.key, basis.b);
    this.opts.showToast?.("已采用 B 组参数（⌘Z 可撤销）", 2400);
    this.render();
    return true;
  }

  render(): void {
    const root = this.opts.container;
    if (!root) return;
    const projectSnap = this.opts.getProjectSnapshot();
    const specs = this.getNumericSpecs();
    root.replaceChildren();

    if (!projectSnap || specs.length === 0) {
      root.classList.add("hidden");
      return;
    }
    root.classList.remove("hidden");

    let spec = specs.find((s) => s.key === this.selectedParamKey);
    if (!spec) {
      spec = specs[0]!;
      this.selectedParamKey = spec.key;
      this.variantBValue = suggestVariantB(spec, this.getCurrentValue(spec));
    }
    const valA = this.getCurrentValue(spec);

    const head = document.createElement("div");
    head.className = "pm-ux-card-head";
    const title = document.createElement("h4");
    title.textContent = "固定书签手感 A/B 对比";
    const badge = document.createElement("span");
    badge.className = "pm-studio-pill";
    badge.textContent = "无墙钟确定性重放";
    head.append(title, badge);

    const sub = document.createElement("p");
    sub.className = "pm-studio-muted";
    sub.textContent = "能力基准场景以相同书签和输入对照 A/B。指标来自固定步长回放，采用后可在当前作品试玩。";

    const controls = document.createElement("div");
    controls.className = "pm-feel-ab-controls";

    // Bookmark select
    const bmLabel = document.createElement("label");
    bmLabel.className = "pm-ux-field";
    const bmSpan = document.createElement("span");
    bmSpan.textContent = "固定书签";
    const bmSelect = document.createElement("select");
    bmSelect.className = "text-field pm-ux-select";
    bmSelect.dataset.feelControl = "bookmark";
    bmSelect.disabled = this.busy;
    for (const bm of FEEL_BOOKMARK_OPTIONS) {
      const opt = document.createElement("option");
      opt.value = bm.id;
      opt.textContent = bm.label;
      if (bm.id === this.selectedBookmarkId) opt.selected = true;
      bmSelect.appendChild(opt);
    }
    bmSelect.addEventListener("change", () => {
      this.selectedBookmarkId = bmSelect.value;
      this.lastResult = null;
      this.comparisonBasis = null;
      this.render();
    });
    bmLabel.append(bmSpan, bmSelect);

    // Parameter select
    const paramLabel = document.createElement("label");
    paramLabel.className = "pm-ux-field";
    const paramSpan = document.createElement("span");
    paramSpan.textContent = "声明手感参数";
    const paramSelect = document.createElement("select");
    paramSelect.className = "text-field pm-ux-select";
    paramSelect.dataset.feelControl = "param";
    paramSelect.disabled = this.busy;
    for (const item of specs) {
      const opt = document.createElement("option");
      opt.value = item.key;
      opt.textContent = `${item.label} (${item.key})`;
      if (item.key === spec.key) opt.selected = true;
      paramSelect.appendChild(opt);
    }
    paramSelect.addEventListener("change", () => {
      this.selectedParamKey = paramSelect.value;
      const nextSpec = specs.find((s) => s.key === paramSelect.value) ?? specs[0]!;
      this.variantBValue = suggestVariantB(nextSpec, this.getCurrentValue(nextSpec));
      this.lastResult = null;
      this.render();
    });
    paramLabel.append(paramSpan, paramSelect);

    controls.append(bmLabel, paramLabel);

    // A vs B numeric row
    const abRow = document.createElement("div");
    abRow.className = "pm-feel-ab-variants";

    const boxA = document.createElement("div");
    boxA.className = "pm-feel-variant-box";
    const labelA = document.createElement("span");
    labelA.className = "pm-feel-variant-tag";
    labelA.textContent = "A 组 · 当前值";
    const valueAEl = document.createElement("strong");
    valueAEl.dataset.feelVariantA = spec.key;
    valueAEl.textContent = `${valA}${spec.unit ? ` ${spec.unit}` : ""}`;
    boxA.append(labelA, valueAEl);

    const boxB = document.createElement("div");
    boxB.className = "pm-feel-variant-box is-b";
    const labelB = document.createElement("span");
    labelB.className = "pm-feel-variant-tag";
    labelB.textContent = "B 组 · 对比值";
    const inputB = document.createElement("input");
    inputB.type = "number";
    inputB.className = "text-field pm-feel-b-input";
    inputB.dataset.feelControl = "variant-b";
    inputB.min = String(spec.min);
    inputB.max = String(spec.max);
    inputB.step = String(spec.step);
    inputB.value = this.variantBValue === null ? "" : String(this.variantBValue);
    inputB.disabled = this.busy;
    inputB.addEventListener("input", () => {
      const n = inputB.value === "" ? NaN : Number(inputB.value);
      this.variantBValue = Number.isFinite(n) ? n : null;
      this.lastResult = null;
      this.comparisonBasis = null;
      adoptBtn.disabled = true;
      root.querySelector?.(".pm-feel-ab-result")?.remove();
    });
    boxB.append(labelB, inputB);

    abRow.append(boxA, boxB);

    const actionRow = document.createElement("div");
    actionRow.className = "pm-feel-ab-actions";

    const runBtn = document.createElement("button");
    runBtn.type = "button";
    runBtn.className = "primary-btn";
    runBtn.dataset.feelAction = "run";
    runBtn.disabled = this.busy || !this.opts.creatorSession.canEditLive();
    runBtn.textContent = this.busy ? "重放对比中…" : "无墙钟重放对比";
    runBtn.addEventListener("click", () => {
      void this.runComparison();
    });

    const adoptBtn = document.createElement("button");
    adoptBtn.type = "button";
    adoptBtn.className = "outline-btn";
    adoptBtn.dataset.feelAction = "adopt";
    adoptBtn.disabled = this.busy || !this.currentComparison();
    adoptBtn.textContent = "采用 B 组参数（⌘Z 可撤销）";
    adoptBtn.addEventListener("click", () => {
      void this.adoptVariantB();
    });

    actionRow.append(runBtn, adoptBtn);

    root.append(head, sub, controls, abRow, actionRow);

    if (this.errorText) {
      const err = document.createElement("div");
      err.className = "pm-ux-alert is-fail";
      err.textContent = this.errorText;
      root.appendChild(err);
    }

    if (this.lastResult && (this.busy || this.currentComparison())) {
      const resBox = document.createElement("div");
      resBox.className = "pm-feel-ab-result";
      resBox.dataset.bookmarkId = this.lastResult.bookmarkId;

      const summaryLine = document.createElement("div");
      summaryLine.className = "pm-feel-ab-summary";
      summaryLine.textContent = this.lastResult.summaryZh;
      resBox.appendChild(summaryLine);

      const table = document.createElement("table");
      table.className = "pm-feel-metrics-table";
      const thead = document.createElement("thead");
      const hRow = document.createElement("tr");
      for (const h of ["手感指标", "A 组", "B 组", "变化 Δ"]) {
        const th = document.createElement("th");
        th.textContent = h;
        hRow.appendChild(th);
      }
      thead.appendChild(hRow);
      table.appendChild(thead);

      const tbody = document.createElement("tbody");
      for (const m of this.lastResult.metrics) {
        const tr = document.createElement("tr");
        tr.dataset.metricKey = m.key;
        const unitSuffix = m.unit ? ` ${m.unit}` : "";

        const tdName = document.createElement("td");
        tdName.textContent = m.labelZh;

        const tdA = document.createElement("td");
        tdA.textContent = `${m.valueA}${unitSuffix}`;

        const tdB = document.createElement("td");
        tdB.textContent = `${m.valueB}${unitSuffix}`;

        const tdDelta = document.createElement("td");
        const sign = m.delta > 0 ? "+" : "";
        tdDelta.textContent = `${sign}${m.delta}${unitSuffix}`;
        if (Math.abs(m.delta) > 1e-4) {
          tdDelta.className = "pm-delta-neutral";
        }

        tr.append(tdName, tdA, tdB, tdDelta);
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      resBox.appendChild(table);
      root.appendChild(resBox);
    }
  }
}

export function createFeelABPanel(options: FeelABPanelOptions): FeelABPanel {
  return new FeelABPanel(options);
}
