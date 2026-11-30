import { afterEach, expect, it, vi } from "vitest";
import { watchWorkbenchDevReload } from "./workbench-dev-reload.js";

type WatchListener = (event: "change" | "rename", filename: string | null) => void;
const { watch } = vi.hoisted(() => ({
  watch: vi.fn<(directory: string, listener: WatchListener) => { on: () => void; close: () => void }>(),
}));
vi.mock("node:fs", () => ({ watch }));

afterEach(() => {
  watch.mockReset();
  vi.useRealTimers();
});

it.each([
  { isPackaged: true, envFlag: "1" },
  { isPackaged: false, envFlag: undefined },
  { isPackaged: false, envFlag: "true" },
])("keeps renderer reload off with isPackaged=$isPackaged and flag=$envFlag", (gate) => {
  const stop = watchWorkbenchDevReload({ ...gate, rendererDir: "renderer", onReload: vi.fn() });
  expect(stop).toBeUndefined();
  expect(watch).not.toHaveBeenCalled();
});

it("debounces reloads of the three renderer assets only in opted-in development", () => {
  vi.useFakeTimers();
  const watcher = { on: vi.fn(), close: vi.fn() };
  watch.mockReturnValue(watcher);
  const onReload = vi.fn();
  const stop = watchWorkbenchDevReload({
    isPackaged: false, envFlag: "1", rendererDir: "renderer", onReload,
  });
  expect(watch).toHaveBeenCalledExactlyOnceWith("renderer", expect.any(Function));
  const onChange = watch.mock.calls[0]![1];

  onChange("change", "app.js.map");
  vi.runAllTimers();
  expect(onReload).not.toHaveBeenCalled();

  onChange("rename", "app.js");
  onChange("change", "styles.css");
  onChange("change", "index.html");
  vi.runAllTimers();
  expect(onReload).toHaveBeenCalledTimes(1);

  onChange("change", "app.js");
  stop!();
  vi.runAllTimers();
  expect(watcher.close).toHaveBeenCalledTimes(1);
  expect(onReload).toHaveBeenCalledTimes(1);
});
