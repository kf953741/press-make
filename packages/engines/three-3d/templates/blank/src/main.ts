import * as THREE from "three";
import { createThreeGameShell } from "@pressmake/three-runtime";
import configData from "./config.json";

export const initialConfig = configData;

const root = document.getElementById("three-root");
if (root) {
  let shell: ReturnType<typeof createThreeGameShell> | null = null;
  try {
    shell = createThreeGameShell({
      container: root,
      look: "standard-pbr",
      preset: "alpine-day",
      sky: false,
      fogColor: "#0d1117",
      fogDensity: 0.004,
      cameraPosition: [0, 3, 6],
      cameraLookAt: [0, 0, 0],
    });
  } catch {
    // Keep blank template resilient when WebGL2 is unavailable.
  }

  if (shell) {
    shell.scene.background = new THREE.Color("#0d1117");
    shell.start();
    window.addEventListener("beforeunload", () => shell?.dispose(), { once: true });
  }
}
