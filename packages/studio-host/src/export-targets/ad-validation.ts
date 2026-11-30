import { parse, type DefaultTreeAdapterTypes } from "parse5";

type Element = DefaultTreeAdapterTypes.Element;

export function adElements(html: string): Element[] {
  const elements: Element[] = [];
  const pending: DefaultTreeAdapterTypes.Node[] = [parse(html)];
  while (pending.length) {
    const node = pending.pop()!;
    if ("tagName" in node) {
      elements.push(node);
      if ("content" in node && node.tagName === "template") {
        pending.push((node as DefaultTreeAdapterTypes.Template).content);
      }
    }
    if ("childNodes" in node) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) pending.push(node.childNodes[i]!);
    }
  }
  return elements;
}

export function attribute(node: Element, name: string): string | undefined {
  return node.attrs.find((attr) => attr.name === name)?.value;
}

export function elementText(node: Element): string {
  return node.childNodes.map((child) => "value" in child ? child.value : "").join("");
}

export function hasMraidTag(html: string): boolean {
  return adElements(html).some((node) =>
    node.tagName === "script" && /(?:^|[\\/])mraid\.js(?:[?#]|$)/i.test(attribute(node, "src")?.trim() ?? ""),
  );
}

function urlValue(value: string): string {
  return value.trim().replace(/[\t\r\n]/g, "").replace(/\\/g, "/");
}

function assertAssetUrl(value: string, location: string): void {
  const url = urlValue(value);
  if (/^(?:data\s*:\s*(?:(?:text|application)\/(?:x-)?(?:java|ecma)script|text\/(?:html|xml)|application\/(?:xhtml\+xml|xml))\b|(?:java|vb)script:)/i.test(url)) {
    throw new Error(`Executable URL in ${location}`);
  }
  if (/^\/\//.test(url) || (/^[a-z][a-z\d+.-]*:/i.test(url) && !/^(?:data|pm-singlefile-asset):/i.test(url))) {
    throw new Error(`External network reference in ${location}: ${url.slice(0, 160)}`);
  }
}

export function assertAdCssUrls(css: string, location: string): void {
  // Decode escapes before checking CSS URLs and ignore comments outside of quoted URLs.
  const cssText = css.replace(/\/\*[^]*?\*\//g, "").replace(
    /\\(?:([0-9a-f]{1,6})\s?|([^\r\n]))/gi,
    (_full, hex: string | undefined, char: string) =>
      hex ? String.fromCodePoint(Math.min(Number.parseInt(hex, 16), 0x10ffff)) : char,
  );
  const urls = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)|@import\s*(?:"([^"]*)"|'([^']*)')/gi;
  for (const match of cssText.matchAll(urls)) {
    assertAssetUrl(match.slice(1).find((value) => value !== undefined) ?? "", location);
  }
}

function srcsetUrls(value: string): string[] {
  const urls: string[] = [];
  let rest = value;
  while ((rest = rest.trimStart().replace(/^,+/, "").trimStart())) {
    const token = /^\S+/.exec(rest)![0];
    if (/^data:/i.test(token)) {
      urls.push(token.replace(/,+$/, ""));
    } else {
      urls.push(...token.split(",").filter(Boolean));
    }
    rest = rest.slice(token.length);
    if (token.endsWith(",")) continue;
    const next = rest.indexOf(",");
    if (next < 0) break;
    rest = rest.slice(next + 1);
  }
  return urls;
}

export function isJavaScriptTag(node: Element): boolean {
  const type = (attribute(node, "type") ?? "").trim().toLowerCase().split(";")[0];
  return !type || type === "module" || /^(?:text|application)\/(?:x-)?(?:javascript|ecmascript)$/.test(type);
}

export function assertAdHtmlUrls(html: string, opts: {
  allowedScript?: string;
  allowedCta?: string;
  checkScript?: (code: string, node: Element) => void;
} = {}): void {
  for (const node of adElements(html)) {
    const tag = node.tagName;
    if (tag === "object" || tag === "embed" || tag === "base" || tag === "iframe" ||
        (tag === "meta" && attribute(node, "http-equiv")?.trim().toLowerCase() === "refresh")) {
      throw new Error(`Unsupported <${tag}> in playable ad`);
    }
    if (tag === "style") assertAdCssUrls(elementText(node), "<style>");
    if (tag === "script" && isJavaScriptTag(node)) opts.checkScript?.(elementText(node), node);
    for (const { name, value } of node.attrs) {
      if (name === "style" || name === "data-pm-singlefile-style") {
        assertAdCssUrls(value, `<${tag} ${name}>`);
      } else if (name === "srcset" || name === "imagesrcset") {
        for (const url of srcsetUrls(value)) assertAssetUrl(url, `<${tag} ${name}>`);
      } else if (["src", "href", "poster", "data", "action", "formaction", "background", "ping"].includes(name)) {
        if (value === opts.allowedScript && tag === "script" && name === "src") continue;
        if (value === opts.allowedCta && tag === "a" && name === "href") continue;
        for (const url of name === "ping" ? value.split(/\s+/) : [value]) {
          assertAssetUrl(url, `<${tag} ${name}>`);
        }
      }
    }
  }
}

export function assertAdScriptUrls(code: string, location: string): void {
  const inertNamespaces = new Set([
    "http://www.w3.org/2000/svg", "http://www.w3.org/1999/xhtml",
    "http://www.w3.org/1999/xlink", "http://www.w3.org/XML/1998/namespace",
  ]);
  const literals = /["'`]\s*((?:https?:|wss?:)?\/\/[^"'\x60\s\\]+|data:(?:text\/html|(?:text|application)\/(?:java|ecma)script)[^"'\x60\s\\]*)/gi;
  for (const match of code.matchAll(literals)) {
    const url = match[1]!;
    if (!inertNamespaces.has(url)) assertAssetUrl(url, location);
  }
}
