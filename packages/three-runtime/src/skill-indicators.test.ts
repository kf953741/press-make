import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import { createGroundSkillIndicators } from "./index.js";

describe("skill-indicators — pooled 3D MOBA / action ground indicators", () => {
  it("shows, updates, auto-progresses, expires, and hides line, circle, and cone indicators using pooled meshes", () => {
    const scene = new THREE.Scene();
    const indicators = createGroundSkillIndicators(scene, {
      groundY: 0.05,
      maxLines: 2,
      maxCircles: 2,
      maxCones: 2,
    });

    expect(scene.children).toContain(indicators.root);
    expect(indicators.root.userData.pressmakeRole).toBe("vfx");
    expect(indicators.root.userData.pmIgnoreArtRecipe).toBe(true);
    const initialChildCount = indicators.root.children.length;

    // 1. Line skillshot with target derivation and auto-progress charge
    indicators.showLine({
      id: "q-slash",
      origin: [0, 0, 0],
      target: [0, 0, 10],
      width: 1.5,
      fillProgress: 0.25,
      durationSec: 0.5,
      autoProgress: true,
    });
    expect(indicators.getStats().activeLines).toBe(1);

    // 2. Circle AoE telegraph with charge progress 0 -> 1
    indicators.showCircle({
      id: "e-ult",
      center: [4, 0, -3],
      radius: 3.5,
      progress: 0.1,
      durationSec: 0.4,
      autoProgress: true,
    });
    expect(indicators.getStats().activeCircles).toBe(1);

    // 3. Cone sector indicator with arbitrary angle (zero geometry reallocation)
    indicators.showCone({
      id: "w-fan",
      origin: [-2, 0, 1],
      direction: [1, 0, 0],
      radius: 5.5,
      angleDeg: 90,
      progress: 0.2,
      durationSec: 0.6,
      autoProgress: true,
    });
    expect(indicators.getStats().activeCones).toBe(1);

    // Updating the same cone ID changes angle in-place without allocating new scene nodes
    indicators.showCone({
      id: "w-fan",
      origin: [-2, 0, 1],
      direction: [0, 0, 1],
      radius: 6.0,
      angleDeg: 120,
      progress: 0.3,
      durationSec: 0.6,
      autoProgress: true,
    });
    expect(indicators.getStats().activeCones).toBe(1);
    expect(indicators.root.children.length).toBe(initialChildCount);

    // Advance halfway: circle expires at 0.4s, line at 0.5s, cone at 0.6s
    indicators.update(0.25);
    expect(indicators.getStats()).toMatchObject({ activeLines: 1, activeCircles: 1, activeCones: 1 });

    indicators.update(0.2); // total 0.45s -> circle expired
    expect(indicators.getStats()).toMatchObject({ activeLines: 1, activeCircles: 0, activeCones: 1 });

    indicators.update(0.2); // total 0.65s -> all expired
    expect(indicators.getStats()).toMatchObject({ activeLines: 0, activeCircles: 0, activeCones: 0 });

    // Persistent indicators hide cleanly via hide* and clear()
    indicators.showLine({ id: "aim", origin: [0, 0, 0], direction: [1, 0, 0], length: 7 });
    indicators.showCircle({ id: "zone", center: [0, 0, 0], radius: 3 });
    indicators.showCone({ id: "arc", origin: [0, 0, 0], direction: [0, 0, -1], radius: 4, angleDeg: 75 });
    expect(indicators.getStats()).toMatchObject({ activeLines: 1, activeCircles: 1, activeCones: 1 });

    indicators.hideLine("aim");
    indicators.hideCircle("zone");
    indicators.hideCone("arc");
    expect(indicators.getStats()).toMatchObject({ activeLines: 0, activeCircles: 0, activeCones: 0 });

    indicators.dispose();
    indicators.dispose();
    expect(scene.children).not.toContain(indicators.root);
    // Post-dispose calls are safe no-ops
    expect(() => indicators.showLine({ origin: [0, 0, 0], direction: [0, 0, 1] })).not.toThrow();
    expect(() => indicators.update(0.016)).not.toThrow();
  });

  it("manages turret/hero range rings (blue/gold/red aggro transitions) and pooled click ripples", () => {
    const scene = new THREE.Scene();
    const indicators = createGroundSkillIndicators(scene, { maxRangeRings: 4, maxRipples: 3 });

    indicators.setRangeRing("red-turret", { center: [0, 0, -12], radius: 7.5, state: "blue" });
    expect(indicators.getStats().activeRangeRings).toBe(1);

    // Switch same turret ring to gold warning and then crimson red aggro
    indicators.setRangeRing("red-turret", { center: [0, 0, -12], radius: 7.5, state: "gold" });
    indicators.update(0.1);
    indicators.setRangeRing("red-turret", { center: [0, 0, -12], radius: 7.5, state: "red" });
    expect(indicators.getStats().activeRangeRings).toBe(1);

    // Hide via null or visible: false
    indicators.setRangeRing("red-turret", { center: [0, 0, -12], radius: 7.5, state: "red", visible: false });
    expect(indicators.getStats().activeRangeRings).toBe(0);

    indicators.setRangeRing("hero-range", { center: [0, 0, 0], radius: 5, state: "ally" });
    expect(indicators.getStats().activeRangeRings).toBe(1);
    indicators.setRangeRing("hero-range", null);
    expect(indicators.getStats().activeRangeRings).toBe(0);

    // Spawn 5 click ripples into pool of capacity 3 -> recycles safely without exceeding capacity
    for (let i = 0; i < 5; i++) {
      indicators.spawnClickRipple([i, 0, -i], { startRadius: 0.2, endRadius: 1.4, durationSec: 0.35 });
    }
    expect(indicators.getStats().activeRipples).toBe(3);

    indicators.update(0.2);
    expect(indicators.getStats().activeRipples).toBe(3);
    indicators.update(0.2);
    expect(indicators.getStats().activeRipples).toBe(0);

    indicators.setRangeRing("stay", { center: [2, 0, 2], radius: 4, state: "aggro" });
    indicators.spawnClickRipple([1, 0, 1], { durationSec: 0.5 });
    indicators.clear();
    expect(indicators.getStats()).toMatchObject({ activeRangeRings: 0, activeRipples: 0 });

    indicators.dispose();
    expect(scene.children).toHaveLength(0);
  });

  it("resets visual time and disposes every unique pooled GPU resource once", () => {
    const scene = new THREE.Scene();
    const indicators = createGroundSkillIndicators(scene, { maxCones: 1 });
    const resources = new Set<THREE.BufferGeometry | THREE.Material>();
    indicators.root.traverse((node) => {
      if (!(node instanceof THREE.Mesh)) return;
      resources.add(node.geometry);
      resources.add(node.material);
    });
    const disposals = [...resources].map((resource) => {
      const dispose = vi.fn();
      resource.addEventListener("dispose", dispose);
      return dispose;
    });
    const coneMaterial = [...resources].find((resource) => resource instanceof THREE.ShaderMaterial)!;
    const cone = { origin: [0, 0, 0] as const, direction: [0, 0, 1] as const, radius: 4, angleDeg: 75 };
    indicators.showCone(cone);
    indicators.update(0.2);
    expect(coneMaterial.uniforms.uTime?.value).toBeGreaterThan(0);
    indicators.clear();
    indicators.showCone(cone);
    expect(coneMaterial.uniforms.uTime?.value).toBe(0);

    const parent = new THREE.Group();
    scene.add(parent);
    parent.add(indicators.root);
    indicators.dispose();
    indicators.dispose();
    expect(parent.children).toHaveLength(0);
    expect(indicators.root.children).toHaveLength(0);
    expect(disposals.length).toBeGreaterThan(0);
    for (const dispose of disposals) expect(dispose).toHaveBeenCalledOnce();
  });
});
