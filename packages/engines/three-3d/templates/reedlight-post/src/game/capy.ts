import * as T from "three";
import { createConfiguredGltfLoader } from "@pressmake/three-runtime/actor-loader";
import assets from "../assets.manifest.json";
import { RIDER_STOPS, riderScale, type RiderMode } from "./stack.ts";
import type { Run } from "./state.ts";

const modelPath = assets.slots.find((slot) => slot.slotId === "capybara-model")?.adoptedPath
  ?? "assets/models/capybara.glb";

function brushedFur(material: T.MeshStandardMaterial, tint: string): T.MeshPhysicalMaterial {
  const coat = new T.MeshPhysicalMaterial({
    color: new T.Color(tint), vertexColors: material.vertexColors,
    roughness: .90, sheen: .67, sheenColor: "#e6af79", sheenRoughness: .84,
  });
  coat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader.replace("#include <common>","#include <common>\nvarying vec3 vFleece;")
      .replace("#include <begin_vertex>","#include <begin_vertex>\nvFleece = transformed;");
    shader.fragmentShader = shader.fragmentShader.replace("#include <common>","#include <common>\nvarying vec3 vFleece;")
      .replace("#include <color_fragment>",`#include <color_fragment>
        vec3 strands = vFleece * vec3(76.0, 121.0, 46.0);
        float fiber = sin(strands.x + sin(strands.z * .63) * 2.4) * sin(strands.y + strands.z * .21);
        float resolvable = 1.0 - clamp(fwidth(strands.x) * .29, 0.0, 1.0);
        diffuseColor.rgb *= 0.99 + fiber * resolvable * .042;
      `);
  };
  return coat;
}

function decorate(prototype: T.Group, scarf: string, fur: string, softwareRasterizer: boolean) {
  const body = prototype.clone(true) as T.Group;
  const materials = new Map<T.Material, T.Material>();
  const eyes: T.Mesh[] = [];
  body.traverse((object) => {
    if (!(object instanceof T.Mesh) || Array.isArray(object.material)) return;
    const source = object.material as T.MeshStandardMaterial;
    if (source.name === "Glass Eyes" || source.name === "Eye Catchlight") eyes.push(object);
    let material = materials.get(source);
    if (!material) {
      const custom = source.clone();
      if (source.name === "Sculpted Fur") {
        material = softwareRasterizer
          ? new T.MeshLambertMaterial({ color: fur, vertexColors: source.vertexColors })
          : brushedFur(source,fur);
      }
      else {
        if (source.name === "Linen Bandana") custom.color.set(scarf);
        if (source.name === "Bandana Stitch") custom.color.set("#eed7ab");
        material = custom;
      }
      materials.set(source,material);
    }
    object.material = material;
    object.castShadow = source.name !== "Whiskers" && source.name !== "Eye Catchlight";
    object.receiveShadow = true;
  });
  return { body, eyes };
}

interface VisualRider {
  root: T.Group;
  body: T.Group;
  eyes: T.Mesh[];
  mode: RiderMode | null;
}

export function createCapys(scene: T.Scene, deck: T.Group, pilot: T.Group, softwareRasterizer: boolean) {
  const riders: VisualRider[] = [];
  let driver: ReturnType<typeof decorate> | undefined;
  const target = new T.Vector3();
  const rotation = new T.Quaternion();
  const euler = new T.Euler(0, 0, 0, "YXZ");

  const ready = createConfiguredGltfLoader().loadAsync(`./${modelPath}`).then(({ scene: character }) => {
    character.name = "Reedlight capybara";
    driver = decorate(character, "#42837a", "#ffe7c4", softwareRasterizer);
    driver.body.scale.setScalar(.67);
    pilot.add(driver.body);
    RIDER_STOPS.forEach((rider, id) => {
      const { body, eyes } = decorate(character,rider.tint,rider.coat,softwareRasterizer);
      const root = new T.Group();
      root.name = rider.name;
      root.add(body);
      root.position.set(rider.x,.252,rider.z);
      root.rotation.y = Math.PI - .16;
      body.scale.setScalar(riderScale(id));
      riders.push({ root, body, eyes, mode:null });
      scene.add(root);
    });
  });

  return {
    ready,
    reset() { riders.forEach((rider) => { rider.mode = null; }); },
    update(run: Run, seconds: number, dt: number) {
      const blink = (s: number) => 1 - .89 * Math.pow(Math.max(0, Math.cos(s)),72);
      if (driver) for (const eye of driver.eyes) eye.scale.y = blink(seconds * 1.39 + 2.30);
      riders.forEach((model, index) => {
        const state = run.pile.riders[index]!;
        const mounted = state.mode === "stacked";
        const parent = mounted ? deck : scene;
        const start = model.mode === null;
        if (model.root.parent !== parent) parent.attach(model.root);
        const relaxed = state.mode === "waiting" || state.mode === "swimming";
        const bob = relaxed ? .027 * Math.sin(seconds * 2.64 + index * 1.12) : 0;
        const glide = start ? 1 : 1 - Math.exp(-dt * (mounted ? 27 : 39));
        const turn = mounted ? Math.PI + (index % 2 === 0 ? .12 : -.19) + state.roll * .38 : state.turn;
        target.set(state.x, state.y + bob, state.z);
        model.root.position.lerp(target,glide);
        rotation.setFromEuler(euler.set(state.pitch, turn + (relaxed ? Math.sin(seconds * .78 + index) * .16 : 0), state.roll));
        model.root.quaternion.slerp(rotation,glide);
        const squash = state.pressure;
        const scale = riderScale(index);
        model.body.scale.set(scale * (1 + squash * .10), scale * (1 - squash * .21), scale * (1 + squash * .081));
        for (const eye of model.eyes) eye.scale.y = blink(seconds * (1.23 + .041 * index) + index * 2.41);
        model.mode = state.mode;
      });
    },
  };
}
