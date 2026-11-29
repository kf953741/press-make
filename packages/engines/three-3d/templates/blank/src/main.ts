import * as THREE from "three";
import configData from "./config.json";

export const initialConfig = configData;

const root = document.getElementById("three-root");
if (root) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color("#0d1117");

  const camera = new THREE.PerspectiveCamera(
    60,
    Math.max(1, root.clientWidth) / Math.max(1, root.clientHeight),
    0.1,
    1000,
  );
  camera.position.set(0, 3, 6);
  camera.lookAt(0, 0, 0);

  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(Math.max(1, root.clientWidth), Math.max(1, root.clientHeight));
  root.appendChild(renderer.domElement);

  const onResize = () => {
    const w = Math.max(1, root.clientWidth);
    const h = Math.max(1, root.clientHeight);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
  };
  window.addEventListener("resize", onResize);

  const renderFrame = () => {
    renderer.render(scene, camera);
    requestAnimationFrame(renderFrame);
  };
  requestAnimationFrame(renderFrame);
}
