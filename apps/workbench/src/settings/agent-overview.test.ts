import { expect, it, vi } from "vitest";
import { createWorkbenchState } from "../state.js";
import { createAgentsPanelController } from "./quota-and-agents-panel.js";
import type { SettingsLocalState, SettingsModalContext } from "./types.js";

it("keeps Antigravity gradient IDs scoped to each agent overview", () => {
  const makeElement = () => ({
    dataset: {} as Record<string, string>,
    innerHTML: "",
    addEventListener() {},
    append() {},
    appendChild() {},
    replaceChildren() {},
    setAttribute() {},
  });
  const created: ReturnType<typeof makeElement>[] = [];
  const list = makeElement();
  vi.stubGlobal("document", {
    getElementById: (id: string) => id === "agent-overview-list" ? list : null,
    createElement: () => {
      const node = makeElement();
      created.push(node);
      return node;
    },
  });
  try {
    const createPanel = () => createAgentsPanelController(
      { state: createWorkbenchState() } as SettingsModalContext,
      { configuredProviders: [], byokPresets: [] } as unknown as SettingsLocalState,
      {
        isAiReady: () => false,
        markInteraction: vi.fn(),
        openAgentDetail: vi.fn(),
        setAiModalTab: vi.fn(),
        persistAgentSettingsNow: vi.fn(),
        triggerImmediateAgentAutosave: vi.fn(),
        persistPendingByokSecretIfPresent: vi.fn(),
        renderByokPresetFields: vi.fn(),
        updateSettingsNavBadges: vi.fn(),
        renderProvidersIfOpen: vi.fn(),
      },
    );
    const renderGradient = (panel: ReturnType<typeof createPanel>) => {
      created.length = 0;
      panel.renderAgentOverviewList();
      return created.find((node) => node.dataset.brand === "antigravity")?.innerHTML;
    };
    const first = createPanel();
    const second = createPanel();

    expect(renderGradient(first)).toContain('id="pm-ag-grad-a-1"');
    expect(renderGradient(first)).toContain('id="pm-ag-grad-a-2"');
    expect(renderGradient(second)).toContain('id="pm-ag-grad-a-1"');
  } finally {
    vi.unstubAllGlobals();
  }
});
