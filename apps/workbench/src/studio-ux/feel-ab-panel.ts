import type { TuningParamSpec } from "@pressmake/protocol";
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
    this.selectedParamKey = null;
    this.variantBValue = null;
    this.lastResult = null;
    this.errorText = "";
    this.render();
  }

  async runComparison(): Promise<FeelABReplayResponse | null> {
    const projectSnap = this.opts.getProjectSnapshot();
    const specs = this.getNumericSpecs();
    if (!projectSnap || specs.length === 0 || this.busy) return null;
    const spec = specs.find((s) => s.key === this.selectedParamKey) ?? specs[0]!;
    const valA = this.getCurrentValue(spec);
    const valB = this.variantBValue ?? suggestVariantB(spec, valA);

    if (typeof this.opts.desktop.runFeelABReplay !== "function") {
      this.errorText = "当前运行环境暂未接入无墙钟手感重放通道";
      this.render();
      return null;
    }

    this.busy = true;
    this.errorText = "";
    this.render();
    try {
      const res = await this.opts.desktop.runFeelABReplay({
        projectId: projectSnap.project.projectId,
        projectSessionId: projectSnap.projectSessionId,
        bookmarkId: this.selectedBookmarkId,
        variantA: { [spec.key]: valA },
        variantB: { [spec.key]: valB },
      });
      this.lastResult = res;
      this.render();
      return res;
    } catch (err) {
      this.errorText = err instanceof Error ? err.message : String(err);
      this.render();
      return null;
    } finally {
      this.busy = false;
      this.render();
    }
  }

  async adoptVariantB(): Promise<boolean> {
    const specs = this.getNumericSpecs();
    const spec = specs.find((s) => s.key === this.selectedParamKey) ?? specs[0];
    if (!spec || this.variantBValue === null || !Number.isFinite(this.variantBValue)) return false;

    const outcome = await this.opts.creatorSession.dispatchEdit({
      target: { kind: "param", key: spec.key },
      patch: { [spec.key]: this.variantBValue },
      source: "slider",
      applyPolicy: "live",
      label: `采用手感 A/B 对比参数：${spec.label} = ${this.variantBValue}`,
    });
    if (!outcome.ok) {
      this.errorText = outcome.reason ?? "采用参数被拒绝";
      this.opts.showToast?.(`采用失败：${this.errorText}`, 2600);
      this.render();
      return false;
    }
    this.opts.onAdopted?.(spec.key, this.variantBValue);
    this.opts.showToast?.(
      `已采用对比值 ${spec.label}=${this.variantBValue}${spec.unit ?? ""}（⌘Z 可撤销）`,
      2400,
    );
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
    if (this.variantBValue === null || !Number.isFinite(this.variantBValue)) {
      this.variantBValue = suggestVariantB(spec, valA);
    }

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
    sub.textContent = "从同一固定书签瞬间重放 A/B 两组参数，并排对比真实手感指标变化，满意一键采用并支持 ⌘Z 撤销。";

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
    for (const bm of FEEL_BOOKMARK_OPTIONS) {
      const opt = document.createElement("option");
      opt.value = bm.id;
      opt.textContent = bm.label;
      if (bm.id === this.selectedBookmarkId) opt.selected = true;
      bmSelect.appendChild(opt);
    }
    bmSelect.addEventListener("change", () => {
      this.selectedBookmarkId = bmSelect.value;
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
    inputB.value = String(this.variantBValue);
    inputB.addEventListener("input", () => {
      const n = Number(inputB.value);
      if (Number.isFinite(n)) this.variantBValue = n;
    });
    boxB.append(labelB, inputB);

    abRow.append(boxA, boxB);

    const actionRow = document.createElement("div");
    actionRow.className = "pm-feel-ab-actions";

    const runBtn = document.createElement("button");
    runBtn.type = "button";
    runBtn.className = "primary-btn";
    runBtn.dataset.feelAction = "run";
    runBtn.disabled = this.busy;
    runBtn.textContent = this.busy ? "重放对比中…" : "无墙钟重放对比";
    runBtn.addEventListener("click", () => {
      void this.runComparison();
    });

    const adoptBtn = document.createElement("button");
    adoptBtn.type = "button";
    adoptBtn.className = "outline-btn";
    adoptBtn.dataset.feelAction = "adopt";
    adoptBtn.disabled = this.busy || !this.lastResult;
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

    if (this.lastResult) {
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
          const improved =
            (m.betterDirection === "lower" && m.delta < 0) ||
            (m.betterDirection === "higher" && m.delta > 0);
          tdDelta.className =
            m.betterDirection === "neutral"
              ? "pm-delta-neutral"
              : improved
                ? "pm-delta-good"
                : "pm-delta-warn";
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
