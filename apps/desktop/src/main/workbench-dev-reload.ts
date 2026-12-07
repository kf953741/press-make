import { watch } from "node:fs";

const RENDERER_FILES = new Set(["app.js", "glb-webgl.js", "styles.css", "index.html"]);
const RELOAD_DEBOUNCE_MS = 120;

export function watchWorkbenchDevReload({
  isPackaged,
  envFlag,
  rendererDir,
  onReload,
}: {
  isPackaged: boolean;
  envFlag: string | undefined;
  rendererDir: string;
  onReload: () => void;
}): (() => void) | undefined {
  if (isPackaged || envFlag !== "1") return undefined;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const watcher = watch(rendererDir, { recursive: true }, (_event, filename) => {
    if (filename && !RENDERER_FILES.has(filename) && !filename.endsWith(".css")) return;
    clearTimeout(timer);
    timer = setTimeout(onReload, RELOAD_DEBOUNCE_MS);
  });
  const stop = () => {
    clearTimeout(timer);
    watcher.close();
  };
  watcher.on("error", (error) => {
    console.warn("[workbench] renderer reload watch stopped:", error);
    stop();
  });
  return stop;
}
