/**
 * Wave 1B Apple Craft — Pure-DOM Creation Stream Chrome Helpers
 * Zero innerHTML: builds icons and structured metadata exclusively via DOM APIs.
 */

const SVG_NS = "http://www.w3.org/2000/svg";

export type CraftVerifyStatus = "passed" | "unchecked" | "failed";

export interface CraftDomDocument {
  createElement(tagName: string): HTMLElement;
  createElementNS?(namespaceURI: string, qualifiedName: string): Element;
}

function appendSvgChild(
  doc: CraftDomDocument,
  parent: Element,
  tag: string,
  attrs: Record<string, string>,
): void {
  const el =
    typeof doc.createElementNS === "function"
      ? doc.createElementNS(SVG_NS, tag)
      : doc.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    el.setAttribute(key, value);
  }
  parent.appendChild(el);
}

/**
 * Pure-DOM verification icon for creation stream proof capsules (zero innerHTML).
 */
export function createCraftVerifyIcon(
  status: CraftVerifyStatus,
  doc: CraftDomDocument = document,
): HTMLSpanElement {
  const icon = doc.createElement("span") as HTMLSpanElement;
  icon.className = `turn-verify-icon pm-craft-verify-icon is-${status}`;
  icon.setAttribute("aria-hidden", "true");

  const svg =
    typeof doc.createElementNS === "function"
      ? doc.createElementNS(SVG_NS, "svg")
      : doc.createElement("svg");
  svg.setAttribute("width", "13");
  svg.setAttribute("height", "13");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", status === "unchecked" ? "1.6" : "1.7");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");

  appendSvgChild(doc, svg, "circle", { cx: "8", cy: "8", r: "6.2" });
  if (status === "passed") {
    appendSvgChild(doc, svg, "path", { d: "M5.3 8.2l1.8 1.8 3.6-3.8" });
  } else if (status === "failed") {
    appendSvgChild(doc, svg, "path", { d: "M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4" });
  } else {
    appendSvgChild(doc, svg, "path", { d: "M5.6 8h4.8" });
  }

  icon.appendChild(svg);
  return icon;
}

/**
 * Pure-DOM quiet intro note for the empty creation stream (zero innerHTML).
 */
export function createCraftEmptyStreamIntro(
  message: string,
  doc: CraftDomDocument = document,
): HTMLDivElement {
  const wrap = doc.createElement("div") as HTMLDivElement;
  wrap.className = "msg-agent pm-craft-stream-intro";
  const prose = doc.createElement("div") as HTMLDivElement;
  prose.className = "agent-prose";
  prose.textContent = message;
  wrap.appendChild(prose);
  return wrap;
}

export function resolveTimelineToneClass(
  overallStatus: "running" | "done" | "error" | "cancelled",
): string {
  switch (overallStatus) {
    case "running":
      return "is-running";
    case "error":
      return "is-error";
    case "cancelled":
      return "is-cancelled";
    default:
      return "is-done";
  }
}
