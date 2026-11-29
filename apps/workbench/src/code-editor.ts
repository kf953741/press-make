import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import {
  HighlightStyle,
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";
import {
  EditorView,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  placeholder as cmPlaceholder,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import type { WorkbenchTheme } from "./types.js";

export type CodeLanguageId =
  | "typescript"
  | "tsx"
  | "javascript"
  | "jsx"
  | "json"
  | "html"
  | "css"
  | "markdown"
  | "plain";

export interface CodeCursorPosition {
  line: number;
  col: number;
}

export interface CodeEditorOptions {
  parent?: HTMLElement;
  doc?: string;
  filePath?: string | null;
  theme?: WorkbenchTheme;
  readOnly?: boolean;
  placeholder?: string;
  onChange?: (value: string) => void;
  onSave?: () => void;
  onCursorChange?: (pos: CodeCursorPosition) => void;
}

const LANGUAGE_LABELS: Record<CodeLanguageId, string> = {
  typescript: "TypeScript",
  tsx: "TSX",
  javascript: "JavaScript",
  jsx: "JSX",
  json: "JSON",
  html: "HTML",
  css: "CSS",
  markdown: "Markdown",
  plain: "纯文本",
};

export function detectCodeLanguage(filePath?: string | null): CodeLanguageId {
  if (!filePath) return "plain";
  const lower = filePath.trim().toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot < 0) return "plain";
  const ext = lower.slice(dot);
  switch (ext) {
    case ".ts":
    case ".mts":
    case ".cts":
      return "typescript";
    case ".tsx":
      return "tsx";
    case ".js":
    case ".mjs":
    case ".cjs":
      return "javascript";
    case ".jsx":
      return "jsx";
    case ".json":
    case ".jsonc":
      return "json";
    case ".html":
    case ".htm":
      return "html";
    case ".css":
      return "css";
    case ".md":
    case ".markdown":
      return "markdown";
    default:
      return "plain";
  }
}

export function getCodeLanguageLabel(lang: CodeLanguageId, filePath?: string | null): string {
  if (lang === "plain" && filePath) {
    const lower = filePath.toLowerCase();
    if (lower.endsWith(".gd")) return "GDScript";
    if (lower.endsWith(".tscn") || lower.endsWith(".tres")) return "Godot Scene";
    if (lower.endsWith(".godot") || lower.endsWith(".cfg")) return "Godot Config";
  }
  return LANGUAGE_LABELS[lang];
}

export function createCodeLanguageExtension(lang: CodeLanguageId): Extension {
  switch (lang) {
    case "typescript":
      return javascript({ typescript: true });
    case "tsx":
      return javascript({ typescript: true, jsx: true });
    case "javascript":
      return javascript();
    case "jsx":
      return javascript({ jsx: true });
    case "json":
      return json();
    case "html":
      return html();
    case "css":
      return css();
    case "markdown":
      return markdown();
    case "plain":
    default:
      return [];
  }
}

const lightHighlightStyle = HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword, tags.modifier, tags.controlKeyword], color: "#8c3b8e", fontWeight: "500" },
  { tag: [tags.string, tags.special(tags.string)], color: "#2b6f47" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: "#9c5616" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: "#8a8a82", fontStyle: "italic" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: "#1d5fa7" },
  { tag: [tags.typeName, tags.className, tags.namespace], color: "#1f6f78" },
  { tag: [tags.propertyName, tags.attributeName], color: "#3d5575" },
  { tag: [tags.tagName], color: "#9a3b34" },
  { tag: [tags.variableName], color: "#1a1a18" },
  { tag: [tags.operator, tags.punctuation, tags.bracket], color: "#5f5f5a" },
  { tag: [tags.heading], color: "#1a1a18", fontWeight: "700" },
  { tag: [tags.link, tags.url], color: "#1d5fa7", textDecoration: "underline" },
  { tag: [tags.invalid], color: "#c24b43", textDecoration: "underline" },
]);

const sharedBaseTheme = EditorView.theme({
  "&": {
    height: "100%",
    fontSize: "12px",
    fontFamily: "var(--pm-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)",
  },
  ".cm-scroller": {
    overflow: "auto",
    lineHeight: "1.58",
    fontFamily: "inherit",
  },
  ".cm-content": {
    padding: "10px 0",
    caretColor: "var(--pm-text)",
  },
  ".cm-line": {
    padding: "0 12px 0 8px",
  },
  ".cm-gutters": {
    borderRight: "1px solid var(--pm-line)",
    fontSize: "11px",
    userSelect: "none",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    padding: "0 8px 0 10px",
    minWidth: "36px",
  },
  ".cm-foldGutter .cm-gutterElement": {
    padding: "0 4px",
  },
  ".cm-panels": {
    backgroundColor: "var(--pm-surface)",
    color: "var(--pm-text)",
    borderBottom: "1px solid var(--pm-line)",
  },
  ".cm-panel.cm-search": {
    padding: "6px 10px",
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "5px",
    fontSize: "11px",
  },
  ".cm-panel.cm-search input.cm-textfield": {
    backgroundColor: "var(--pm-pane)",
    color: "var(--pm-text)",
    border: "1px solid var(--pm-line-strong)",
    borderRadius: "5px",
    padding: "3px 7px",
    fontSize: "11px",
    outline: "none",
  },
  ".cm-panel.cm-search button.cm-button": {
    backgroundImage: "none",
    backgroundColor: "var(--pm-bubble)",
    color: "var(--pm-text)",
    border: "1px solid var(--pm-line-strong)",
    borderRadius: "5px",
    padding: "2px 8px",
    fontSize: "10.5px",
    cursor: "pointer",
  },
  ".cm-panel.cm-search button[name='close']": {
    color: "var(--pm-text-2)",
    cursor: "pointer",
  },
  "&.cm-focused": {
    outline: "none",
  },
});

const darkSurfaceTheme = EditorView.theme(
  {
    "&": {
      backgroundColor: "#141414",
      color: "#ececec",
    },
    ".cm-gutters": {
      backgroundColor: "#171717",
      color: "#6e6e6e",
    },
    ".cm-activeLine": {
      backgroundColor: "rgba(255, 255, 255, 0.035)",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "rgba(255, 255, 255, 0.055)",
      color: "#c8c8c8",
    },
    ".cm-selectionBackground, ::selection": {
      backgroundColor: "rgba(214, 173, 102, 0.24) !important",
    },
    ".cm-cursor": {
      borderLeftColor: "#ececec",
    },
  },
  { dark: true },
);

const lightSurfaceTheme = EditorView.theme(
  {
    "&": {
      backgroundColor: "#fafaf8",
      color: "#1a1a18",
    },
    ".cm-gutters": {
      backgroundColor: "#f3f3ef",
      color: "#8f8f88",
    },
    ".cm-activeLine": {
      backgroundColor: "rgba(0, 0, 0, 0.03)",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "rgba(0, 0, 0, 0.055)",
      color: "#3f3f3a",
    },
    ".cm-selectionBackground, ::selection": {
      backgroundColor: "rgba(168, 121, 35, 0.2) !important",
    },
    ".cm-cursor": {
      borderLeftColor: "#1a1a18",
    },
  },
  { dark: false },
);

export function createCodeThemeExtension(theme: WorkbenchTheme): Extension {
  return theme === "dark"
    ? [oneDark, darkSurfaceTheme]
    : [syntaxHighlighting(lightHighlightStyle), lightSurfaceTheme];
}

function cursorFromState(state: EditorState): CodeCursorPosition {
  const head = state.selection.main.head;
  const lineInfo = state.doc.lineAt(head);
  return {
    line: lineInfo.number,
    col: head - lineInfo.from + 1,
  };
}

/**
 * CodeMirror 6 wrapper for Press Make Workbench's Code Studio.
 * Supports instant dark/light theme switching, extension-based syntax highlighting,
 * search panel (`Cmd/Ctrl+F`), save shortcut (`Cmd/Ctrl+S`), read-only toggling,
 * and headless EditorState operation for Node unit tests.
 */
export class CodeEditorController {
  private readonly languageCompartment = new Compartment();
  private readonly themeCompartment = new Compartment();
  private readonly readOnlyCompartment = new Compartment();
  private readonly onChange: ((value: string) => void) | undefined;
  private readonly onSave: (() => void) | undefined;
  private readonly onCursorChange: ((pos: CodeCursorPosition) => void) | undefined;
  private readonly placeholderText: string | undefined;

  private view: EditorView | null = null;
  private headlessState: EditorState | null = null;
  private currentTheme: WorkbenchTheme;
  private currentLanguage: CodeLanguageId;
  private currentFilePath: string | null;
  private currentReadOnly: boolean;
  private suppressChange = false;
  private destroyed = false;

  constructor(options: CodeEditorOptions = {}) {
    this.onChange = options.onChange;
    this.onSave = options.onSave;
    this.onCursorChange = options.onCursorChange;
    this.placeholderText = options.placeholder;
    this.currentTheme = options.theme ?? "dark";
    this.currentFilePath = options.filePath ?? null;
    this.currentLanguage = detectCodeLanguage(this.currentFilePath);
    this.currentReadOnly = options.readOnly ?? false;

    const initialDoc = (options.doc ?? "").replace(/\r\n?/g, "\n");
    const extensions = this.buildExtensions(this.placeholderText);
    const state = EditorState.create({
      doc: initialDoc,
      extensions,
    });

    if (options.parent) {
      this.view = new EditorView({
        state,
        parent: options.parent,
      });
    } else {
      this.headlessState = state;
    }
    this.emitCursor();
  }

  private buildExtensions(placeholderText?: string): Extension[] {
    const saveKeyBinding = {
      key: "Mod-s",
      run: () => {
        this.onSave?.();
        return true;
      },
    };

    return [
      sharedBaseTheme,
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      history(),
      foldGutter(),
      drawSelection(),
      dropCursor(),
      indentOnInput(),
      bracketMatching(),
      closeBrackets(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      search({ top: true }),
      keymap.of([
        saveKeyBinding,
        indentWithTab,
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...foldKeymap,
      ]),
      EditorState.tabSize.of(2),
      this.languageCompartment.of(createCodeLanguageExtension(this.currentLanguage)),
      this.themeCompartment.of(createCodeThemeExtension(this.currentTheme)),
      this.readOnlyCompartment.of([
        EditorState.readOnly.of(this.currentReadOnly),
        EditorView.editable.of(!this.currentReadOnly),
      ]),
      ...(placeholderText ? [cmPlaceholder(placeholderText)] : []),
      EditorView.updateListener.of((update) => {
        if (update.docChanged && !this.suppressChange) {
          this.onChange?.(update.state.doc.toString());
        }
        if (update.docChanged || update.selectionSet) {
          this.onCursorChange?.(cursorFromState(update.state));
        }
      }),
    ];
  }

  private getActiveState(): EditorState {
    if (this.view) return this.view.state;
    if (this.headlessState) return this.headlessState;
    throw new Error("CodeEditorController has been destroyed");
  }

  private emitCursor(): void {
    if (this.destroyed) return;
    this.onCursorChange?.(cursorFromState(this.getActiveState()));
  }

  getValue(): string {
    if (this.destroyed) return "";
    return this.getActiveState().doc.toString();
  }

  getLanguage(): CodeLanguageId {
    return this.currentLanguage;
  }

  getLanguageLabel(): string {
    return getCodeLanguageLabel(this.currentLanguage, this.currentFilePath);
  }

  getTheme(): WorkbenchTheme {
    return this.currentTheme;
  }

  isReadOnly(): boolean {
    return this.currentReadOnly;
  }

  getCursor(): CodeCursorPosition {
    if (this.destroyed) return { line: 1, col: 1 };
    return cursorFromState(this.getActiveState());
  }

  /**
   * Loads a new document (resets undo history when switching files) and updates syntax mode.
   */
  setDocument(content: string, filePath?: string | null, opts?: { preserveHistory?: boolean }): void {
    if (this.destroyed) return;
    const normalized = content.replace(/\r\n?/g, "\n");
    const nextFilePath = filePath !== undefined ? filePath : this.currentFilePath;
    const nextLang = detectCodeLanguage(nextFilePath);
    const fileChanged = nextFilePath !== this.currentFilePath;
    this.currentFilePath = nextFilePath;
    this.currentLanguage = nextLang;

    const currentDoc = this.getValue();
    if (!fileChanged && currentDoc === normalized) {
      return;
    }

    if (fileChanged && !opts?.preserveHistory) {
      const nextState = EditorState.create({
        doc: normalized,
        extensions: this.buildExtensions(this.placeholderText),
      });
      this.suppressChange = true;
      try {
        if (this.view) {
          this.view.setState(nextState);
        } else {
          this.headlessState = nextState;
        }
      } finally {
        this.suppressChange = false;
      }
      this.emitCursor();
      return;
    }

    const effects = [this.languageCompartment.reconfigure(createCodeLanguageExtension(nextLang))];
    const changes =
      currentDoc !== normalized
        ? { from: 0, to: currentDoc.length, insert: normalized }
        : undefined;

    this.suppressChange = true;
    try {
      if (this.view) {
        this.view.dispatch({ ...(changes ? { changes } : {}), effects });
      } else if (this.headlessState) {
        this.headlessState = this.headlessState.update({
          ...(changes ? { changes } : {}),
          effects,
        }).state;
      }
    } finally {
      this.suppressChange = false;
    }
    this.emitCursor();
  }

  /**
   * Applies a user-like content replacement (triggers `onChange` unless read-only).
   */
  replaceContent(content: string): void {
    if (this.destroyed || this.currentReadOnly) return;
    const normalized = content.replace(/\r\n?/g, "\n");
    const current = this.getValue();
    if (current === normalized) return;
    const changes = { from: 0, to: current.length, insert: normalized };
    if (this.view) {
      this.view.dispatch({ changes });
    } else if (this.headlessState) {
      this.headlessState = this.headlessState.update({ changes }).state;
      this.onChange?.(this.headlessState.doc.toString());
      this.emitCursor();
    }
  }

  setLanguageForPath(filePath: string | null): CodeLanguageId {
    if (this.destroyed) return this.currentLanguage;
    this.currentFilePath = filePath;
    const nextLang = detectCodeLanguage(filePath);
    if (nextLang === this.currentLanguage) return nextLang;
    this.currentLanguage = nextLang;
    const effects = this.languageCompartment.reconfigure(createCodeLanguageExtension(nextLang));
    if (this.view) {
      this.view.dispatch({ effects });
    } else if (this.headlessState) {
      this.headlessState = this.headlessState.update({ effects }).state;
    }
    return nextLang;
  }

  setTheme(theme: WorkbenchTheme): void {
    if (this.destroyed || theme === this.currentTheme) return;
    this.currentTheme = theme;
    const effects = this.themeCompartment.reconfigure(createCodeThemeExtension(theme));
    if (this.view) {
      this.view.dispatch({ effects });
    } else if (this.headlessState) {
      this.headlessState = this.headlessState.update({ effects }).state;
    }
  }

  setReadOnly(readOnly: boolean): void {
    if (this.destroyed || readOnly === this.currentReadOnly) return;
    this.currentReadOnly = readOnly;
    const effects = this.readOnlyCompartment.reconfigure([
      EditorState.readOnly.of(readOnly),
      EditorView.editable.of(!readOnly),
    ]);
    if (this.view) {
      this.view.dispatch({ effects });
    } else if (this.headlessState) {
      this.headlessState = this.headlessState.update({ effects }).state;
    }
  }

  openSearch(): boolean {
    if (this.destroyed || !this.view) return false;
    this.view.focus();
    return openSearchPanel(this.view);
  }

  focus(): void {
    if (!this.destroyed) {
      this.view?.focus();
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.view?.destroy();
    this.view = null;
    this.headlessState = null;
  }
}
