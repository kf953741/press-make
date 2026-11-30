import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import electronPath from "electron";
import { watchWorkbench } from "../../workbench/scripts/build.mjs";

const desktopDir = fileURLToPath(new URL("../", import.meta.url));
const stopWatching = await watchWorkbench({ sourcemap: true });
const env = { ...process.env, PRESSMAKE_DEV_UI_WATCH: "1" };
delete env.ELECTRON_RUN_AS_NODE;
const electron = spawn(electronPath, ["."], {
  cwd: desktopDir,
  env,
  stdio: "inherit",
});

function stopElectron() {
  electron.kill();
}

process.once("SIGINT", stopElectron);
process.once("SIGTERM", stopElectron);
try {
  process.exitCode = await new Promise((resolve, reject) => {
    electron.once("error", reject);
    electron.once("exit", (code, signal) => {
      resolve(code ?? (signal === "SIGTERM" || signal === "SIGINT" ? 0 : 1));
    });
  });
} finally {
  process.off("SIGINT", stopElectron);
  process.off("SIGTERM", stopElectron);
  await stopWatching();
}
