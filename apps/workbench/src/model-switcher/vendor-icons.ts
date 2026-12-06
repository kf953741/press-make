import type { AiEngineMode } from "@pressmake/protocol";

export type VendorIconKey =
  | "antigravity"
  | "codex"
  | "claude"
  | "openai"
  | "google"
  | "deepseek"
  | "openrouter"
  | "custom";

const SVG_NS = "http://www.w3.org/2000/svg";
let svgGradSeq = 0;

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string>,
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, v);
  }
  return node;
}

export function resolveVendorIconKey(input: {
  engine: AiEngineMode;
  providerId?: string;
  presetId?: string;
  modelId?: string;
}): VendorIconKey {
  if (input.engine === "acp-cli") return "antigravity";
  if (input.engine === "codex-cli") return "codex";
  if (input.engine === "claude-code") return "claude";

  const prov = (input.providerId || input.presetId || "").toLowerCase();
  const model = (input.modelId || "").toLowerCase();
  if (prov === "google" || prov.includes("gemini")) return "google";
  if (prov === "anthropic" || prov.includes("claude")) return "claude";
  if (prov === "openai") return "openai";
  if (prov === "deepseek") return "deepseek";
  if (prov === "openrouter") {
    if (model.startsWith("anthropic/")) return "claude";
    if (model.startsWith("google/")) return "google";
    if (model.startsWith("openai/")) return "openai";
    if (model.startsWith("deepseek/")) return "deepseek";
    return "openrouter";
  }
  return "custom";
}

export function createVendorIconSvg(vendor: VendorIconKey, size = 16): SVGSVGElement {
  const s = String(size);
  switch (vendor) {
    case "antigravity": {
      const gid1 = `pm-ms-ag-a-${++svgGradSeq}`;
      const gid2 = `pm-ms-ag-b-${svgGradSeq}`;
      const svg = svgEl("svg", {
        width: s,
        height: s,
        viewBox: "0 0 24 24",
        fill: "none",
        "aria-hidden": "true",
      });
      const defs = svgEl("defs", {});
      const lg1 = svgEl("linearGradient", {
        id: gid1,
        x1: "4",
        y1: "20",
        x2: "20",
        y2: "4",
        gradientUnits: "userSpaceOnUse",
      });
      lg1.append(
        svgEl("stop", { offset: "0%", "stop-color": "#34A853" }),
        svgEl("stop", { offset: "36%", "stop-color": "#06B6D4" }),
        svgEl("stop", { offset: "70%", "stop-color": "#4285F4" }),
        svgEl("stop", { offset: "100%", "stop-color": "#A855F7" }),
      );
      const lg2 = svgEl("linearGradient", {
        id: gid2,
        x1: "8",
        y1: "15",
        x2: "16.5",
        y2: "16.5",
        gradientUnits: "userSpaceOnUse",
      });
      lg2.append(
        svgEl("stop", { offset: "0%", "stop-color": "#FBBC05" }),
        svgEl("stop", { offset: "100%", "stop-color": "#EA4335" }),
      );
      defs.append(lg1, lg2);
      svg.append(
        defs,
        svgEl("path", {
          d: "M5.2 19.6L10.95 4.4c.42-1.08 1.68-1.08 2.1 0l5.75 15.2c.24.64-.46 1.18-1.02.8-2.2-1.5-4.08-2.25-5.78-2.25s-3.58.75-5.78 2.25c-.56.38-1.26-.16-1.02-.8Z",
          stroke: `url(#${gid1})`,
          "stroke-width": "2.3",
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
        }),
        svgEl("path", {
          d: "M8.6 15.2c2.1-1.15 4.7-1.15 6.8 0",
          stroke: `url(#${gid2})`,
          "stroke-width": "2.2",
          "stroke-linecap": "round",
        }),
      );
      return svg;
    }

    case "codex": {
      const svg = svgEl("svg", {
        width: s,
        height: s,
        viewBox: "0 0 22 22",
        fill: "none",
        "aria-hidden": "true",
      });
      svg.append(
        svgEl("rect", { x: "0.75", y: "0.75", width: "20.5", height: "20.5", rx: "5.5", fill: "#5B6BF8" }),
        svgEl("path", {
          d: "M6.2 8.2l3.3 2.8-3.3 2.8",
          stroke: "#FFFFFF",
          "stroke-width": "1.95",
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
        }),
        svgEl("path", {
          d: "M11.6 13.8h4.2",
          stroke: "#FFFFFF",
          "stroke-width": "1.95",
          "stroke-linecap": "round",
        }),
      );
      return svg;
    }

    case "claude": {
      const svg = svgEl("svg", {
        width: s,
        height: s,
        viewBox: "0 0 24 24",
        fill: "none",
        "aria-hidden": "true",
      });
      svg.append(
        svgEl("path", {
          d: "M12 2.8v18.4M2.8 12h18.4M5.5 5.5l13 13M18.5 5.5l-13 13M8.4 3.5l7.2 17M20.5 8.4l-17 7.2",
          stroke: "#D97757",
          "stroke-width": "2.1",
          "stroke-linecap": "round",
        }),
        svgEl("circle", { cx: "12", cy: "12", r: "2.3", fill: "#D97757" }),
      );
      return svg;
    }

    case "google": {
      const gid = `pm-ms-gem-${++svgGradSeq}`;
      const svg = svgEl("svg", {
        width: s,
        height: s,
        viewBox: "0 0 24 24",
        fill: "none",
        "aria-hidden": "true",
      });
      const defs = svgEl("defs", {});
      const lg = svgEl("linearGradient", {
        id: gid,
        x1: "3",
        y1: "21",
        x2: "21",
        y2: "3",
        gradientUnits: "userSpaceOnUse",
      });
      lg.append(
        svgEl("stop", { offset: "0%", "stop-color": "#4285F4" }),
        svgEl("stop", { offset: "55%", "stop-color": "#5E97F6" }),
        svgEl("stop", { offset: "100%", "stop-color": "#A78BFA" }),
      );
      defs.append(lg);
      svg.append(
        defs,
        svgEl("path", {
          d: "M12 2.4C12.7 7.6 16.4 11.3 21.6 12C16.4 12.7 12.7 16.4 12 21.6C11.3 16.4 7.6 12.7 2.4 12C7.6 11.3 11.3 7.6 12 2.4Z",
          fill: `url(#${gid})`,
        }),
      );
      return svg;
    }

    case "openai": {
      const svg = svgEl("svg", {
        width: s,
        height: s,
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.75",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
        "aria-hidden": "true",
      });
      svg.append(
        svgEl("circle", { cx: "12", cy: "12", r: "8.2" }),
        svgEl("path", { d: "M12 3.8v16.4M4.9 7.9l14.2 8.2M19.1 7.9L4.9 16.1" }),
      );
      return svg;
    }

    case "deepseek": {
      const svg = svgEl("svg", {
        width: s,
        height: s,
        viewBox: "0 0 24 24",
        fill: "none",
        "aria-hidden": "true",
      });
      svg.append(
        svgEl("circle", { cx: "12", cy: "12", r: "9.2", stroke: "#4D8BFF", "stroke-width": "1.9" }),
        svgEl("path", {
          d: "M7.4 13.6c1.5-2.6 3.5-4 6.2-4 1.6 0 2.6.6 3.2 1.4-1.3 2.5-3.4 4.2-6.4 4.2-1.2 0-2.2-.5-3-1.6Z",
          fill: "#4D8BFF",
        }),
      );
      return svg;
    }

    case "openrouter": {
      const svg = svgEl("svg", {
        width: s,
        height: s,
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.8",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
        "aria-hidden": "true",
      });
      svg.append(
        svgEl("circle", { cx: "5.5", cy: "12", r: "2.2" }),
        svgEl("circle", { cx: "18.5", cy: "6.5", r: "2.2" }),
        svgEl("circle", { cx: "18.5", cy: "17.5", r: "2.2" }),
        svgEl("path", { d: "M7.7 11.1L16.4 7.4M7.7 12.9l8.7 3.7" }),
      );
      return svg;
    }

    default: {
      const svg = svgEl("svg", {
        width: s,
        height: s,
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.8",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
        "aria-hidden": "true",
      });
      svg.append(
        svgEl("rect", { x: "4", y: "4", width: "16", height: "16", rx: "4.5" }),
        svgEl("path", { d: "M9 12h6M12 9v6" }),
      );
      return svg;
    }
  }
}

export function createUiIconSvg(
  kind: "chevron-right" | "arrow-left" | "check" | "refresh",
  size = 14,
): SVGSVGElement {
  const s = String(size);
  const svg = svgEl("svg", {
    width: s,
    height: s,
    viewBox: "0 0 16 16",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.6",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  });
  if (kind === "chevron-right") {
    svg.append(svgEl("path", { d: "M6 3.5L10.5 8 6 12.5" }));
  } else if (kind === "arrow-left") {
    svg.append(svgEl("path", { d: "M10.5 3.5L6 8l4.5 4.5" }));
  } else if (kind === "check") {
    svg.append(svgEl("path", { d: "M3.2 8.4l3 3 6.6-6.8" }));
  } else {
    svg.append(
      svgEl("path", { d: "M13 8a5 5 0 1 1-1.4-3.5" }),
      svgEl("path", { d: "M13 3.2v2.9h-2.9" }),
    );
  }
  return svg;
}
