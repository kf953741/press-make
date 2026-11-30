/**
 * Zero-dependency, pure-DOM safe Markdown renderer for Press Make Workbench chat prose.
 * Never assigns `innerHTML` and only activates `http://` / `https://` links via the host callback.
 */

function isSafeExternalUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function appendInlineMarkdown(
  parent: HTMLElement,
  text: string,
  onOpenExternalUrl?: (url: string) => void,
): void {
  const tokenRe = /(\*\*([^*\n]+)\*\*|`([^`\n]+)`|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\))/g;
  let lastIndex = 0;
  for (let match = tokenRe.exec(text); match !== null; match = tokenRe.exec(text)) {
    if (match.index > lastIndex) {
      parent.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    if (match[2] !== undefined) {
      const strong = document.createElement("strong");
      strong.textContent = match[2];
      parent.appendChild(strong);
    } else if (match[3] !== undefined) {
      const code = document.createElement("code");
      code.className = "md-inline-code";
      code.textContent = match[3];
      parent.appendChild(code);
    } else if (match[4] !== undefined && match[5] !== undefined) {
      const label = match[4];
      const href = match[5];
      if (isSafeExternalUrl(href) && onOpenExternalUrl) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "md-link";
        btn.textContent = label;
        btn.title = href;
        btn.addEventListener("click", () => onOpenExternalUrl(href));
        parent.appendChild(btn);
      } else {
        parent.appendChild(document.createTextNode(`${label} (${href})`));
      }
    }
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIndex)));
  }
}

export function renderSafeMarkdown(
  container: HTMLElement,
  rawText: string,
  onOpenExternalUrl?: (url: string) => void,
): void {
  container.replaceChildren();
  const normalized = rawText.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return;

  const lines = normalized.split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block
    if (line.trim().startsWith("```")) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith("```")) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      const pre = document.createElement("pre");
      pre.className = "md-code-block";
      const code = document.createElement("code");
      code.textContent = codeLines.join("\n");
      pre.appendChild(code);
      container.appendChild(pre);
      continue;
    }

    // Unordered list
    if (/^\s*[-*•]\s+/.test(line)) {
      const ul = document.createElement("ul");
      ul.className = "md-list";
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i]!)) {
        const li = document.createElement("li");
        appendInlineMarkdown(li, lines[i]!.replace(/^\s*[-*•]\s+/, ""), onOpenExternalUrl);
        ul.appendChild(li);
        i++;
      }
      container.appendChild(ul);
      continue;
    }

    // Ordered list
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const ol = document.createElement("ol");
      ol.className = "md-list";
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i]!)) {
        const li = document.createElement("li");
        appendInlineMarkdown(li, lines[i]!.replace(/^\s*\d+[.)]\s+/, ""), onOpenExternalUrl);
        ol.appendChild(li);
        i++;
      }
      container.appendChild(ol);
      continue;
    }

    // Heading (### / ## / #)
    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(line.trim());
    if (headingMatch) {
      const h = document.createElement("div");
      h.className = "md-heading";
      appendInlineMarkdown(h, headingMatch[2]!, onOpenExternalUrl);
      container.appendChild(h);
      i++;
      continue;
    }

    // Paragraph (join contiguous plain text lines until blank line or block start)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim().length > 0 &&
      !lines[i]!.trim().startsWith("```") &&
      !/^\s*[-*•]\s+/.test(lines[i]!) &&
      !/^\s*\d+[.)]\s+/.test(lines[i]!) &&
      !/^#{1,3}\s+/.test(lines[i]!.trim())
    ) {
      paraLines.push(lines[i]!);
      i++;
    }
    const p = document.createElement("p");
    p.className = "md-para";
    for (let idx = 0; idx < paraLines.length; idx++) {
      if (idx > 0) p.appendChild(document.createElement("br"));
      appendInlineMarkdown(p, paraLines[idx]!, onOpenExternalUrl);
    }
    container.appendChild(p);
  }
}
