import { GameSnapshotSchema, type ExperienceProbe, type GameSnapshot, type PlaytestProfile, type UiCraftFrame, type ViewportId } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { replayControlDuration } from "./experience-replay.js";
import { decodeStandardPngRgba } from "./png.js";
import {
  IN_PAGE_COLLECT_UI_CRAFT_FN, measurePrimaryControlPaint, type UiCraftActorRigDiagnostic,
  type UiCraftFighterProjection, type UiCraftHpFrameSample, type UiCraftOverlaySurface, type UiCraftViewportInput,
} from "./ui-craft-audit.js";
import type { CssRectTuple } from "./ui-layout-audit.js";

export interface CapturedUiCraftFrame extends Omit<UiCraftFrame, "path"> {
  readonly png: Buffer;
}

interface ActorSample {
  readonly actorId: string;
  readonly height: number;
  readonly jointCount: number;
  readonly meshId?: string;
  readonly pose: readonly number[];
}

interface HudSample {
  readonly currentWidthRatio: number;
  readonly trailWidthRatio: number;
  readonly fillFromRight: boolean;
  readonly rect: CssRectTuple;
  readonly opposingBars: boolean;
  readonly opposingPortraits: boolean;
}

interface CraftDom {
  readonly probeDetected: boolean;
  readonly textSamples: NonNullable<UiCraftViewportInput["textSamples"]>;
  readonly primaryControls: NonNullable<UiCraftViewportInput["primaryControls"]>;
  readonly opaqueOverlays: readonly UiCraftOverlaySurface[];
  readonly cssSize: readonly [number, number];
}

const readFighters = String.raw`(ids => {
  const sceneProbe = window.__PRESSMAKE_SCENE_PROBE__;
  const entry = typeof sceneProbe === "function" ? sceneProbe() : sceneProbe?.scene ? sceneProbe : sceneProbe?.active;
  if (!entry || !window.__pmGetGameplayAuditContext?.(entry)) return null;
  const { scene, camera, renderer } = entry;
  const list = renderer.renderLists?.get(scene, 0);
  if (!list) return null;
  const drawn = new Set([...list.opaque, ...list.transparent, ...list.transmissive].map(item => item.object));
  const canvas = renderer.domElement.getBoundingClientRect();
  if (canvas.width < 1 || canvas.height < 1) return null;
  const projections = [], rig = [];
  for (const actorId of ids) {
    const root = scene.getObjectByName(actorId);
    if (!root || !root.visible) continue;
    const bounds = [Infinity, Infinity, -Infinity, -Infinity];
    let skin = null;
    let height = 0;
    root.traverse((mesh) => {
      if (!drawn.has(mesh) || !mesh.geometry || !mesh.visible) return;
      const material = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      if (!material.some(m => m && m.visible && m.opacity >= 0.1)) return;
      if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
      const { min, max } = mesh.geometry.boundingBox;
      height = Math.max(height, max.y - min.y);
      const point = min.clone();
      for (const x of [min.x, max.x]) for (const y of [min.y, max.y]) for (const z of [min.z, max.z]) {
        point.set(x, y, z).applyMatrix4(mesh.matrixWorld).project(camera);
        if (point.z < -1 || point.z > 1 || !Number.isFinite(point.x + point.y)) continue;
        const sx = canvas.left + (point.x + 1) * canvas.width / 2;
        const sy = canvas.top + (1 - point.y) * canvas.height / 2;
        bounds[0] = Math.min(bounds[0], sx); bounds[1] = Math.min(bounds[1], sy);
        bounds[2] = Math.max(bounds[2], sx); bounds[3] = Math.max(bounds[3], sy);
      }
      const attrs = mesh.geometry.attributes;
      if (mesh.isSkinnedMesh && mesh.skeleton?.bones?.length && attrs.position?.count && attrs.skinWeight && attrs.skinIndex &&
          (!skin || attrs.position.count > skin.geometry.attributes.position.count)) skin = mesh;
    });
    const left = Math.max(canvas.left, bounds[0]), top = Math.max(canvas.top, bounds[1]);
    const right = Math.min(canvas.right, bounds[2]), bottom = Math.min(canvas.bottom, bounds[3]);
    if (right - left < 4 || bottom - top < 4) continue;
    projections.push({ actorId, rectCss: [left, top, right - left, bottom - top] });
    const pose = [];
    if (skin) {
      const attrs = skin.geometry.attributes;
      const n = attrs.position.count;
      const point = skin.position.clone();
      // A deformation sample is in mesh space. Root translation/rotation cannot move these vertices.
      for (let sample = 0; sample < Math.min(96, n); sample++) {
        const vertex = Math.floor(sample * n / Math.min(96, n));
        const weight = attrs.skinWeight.getX(vertex) + attrs.skinWeight.getY(vertex) + attrs.skinWeight.getZ(vertex) + attrs.skinWeight.getW(vertex);
        if (!Number.isFinite(weight) || weight < 0.8) continue;
        skin.getVertexPosition(vertex, point);
        pose.push(point.x, point.y, point.z);
      }
    }
    const meshId = skin ? skin.name + ":" + skin.geometry.attributes.position.count + ":" + skin.skeleton.bones.map(bone => bone.name).join("/") : undefined;
    rig.push({ actorId, height, jointCount: skin?.skeleton.bones.length ?? 0, meshId, pose });
  }
  return { projections, rig };
})`;

const readFighterHud = String.raw`(defender => {
  const visible = el => {
    if (!el || typeof el.checkVisibility !== "function" || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= 0 &&
      r.right <= document.documentElement.clientWidth && r.bottom <= document.documentElement.clientHeight;
  };
  const label = (el) => el.getAttribute("data-pm-hp-bar");
  const bars = [...document.querySelectorAll("[data-pm-hp-bar]")].slice(0, 12).filter(visible);
  const oppositeSides = (elements) => {
    const side = el => { const r = el.getBoundingClientRect(); return r.left + r.width / 2 < innerWidth / 2; };
    return elements.some(side) && elements.some(el => !side(el));
  };
  const bar = bars.find(el => label(el) === defender);
  if (!bar) return null;
  const fill = [...bar.querySelectorAll("[data-pm-hp-fill]")].find(el => el.getAttribute("data-pm-hp-fill") === defender);
  const trail = [...bar.querySelectorAll("[data-pm-hp-trail]")].find(el => el.getAttribute("data-pm-hp-trail") === defender);
  const foreground = el => el?.checkVisibility?.({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true });
  if (!foreground(fill) || !foreground(trail)) return null;
  const r = bar.getBoundingClientRect(), f = fill.getBoundingClientRect(), t = trail.getBoundingClientRect();
  const left = r.left + bar.clientLeft, top = r.top + bar.clientTop;
  const width = bar.clientWidth, height = bar.clientHeight;
  if (width < 12 || height < 3 || f.width > width + 1 || t.width > width + 1 || f.height < height * 0.5 || t.height < height * 0.5) return null;
  const fillFromRight = Math.abs(f.right - left - width) < 2 && Math.abs(f.left - left) >= 2;
  if (!(fillFromRight ? Math.abs(t.right - left - width) < 2 : Math.abs(f.left - left) < 2 && Math.abs(t.left - left) < 2)) return null;
  const portraits = [...document.querySelectorAll("[data-pm-fighter-portrait]")].slice(0, 12).filter(el =>
    visible(el) && [...el.querySelectorAll("img")].some(img => visible(img) && img.complete && img.naturalWidth > 0));
  return {
    currentWidthRatio: Math.min(1, f.width / width), trailWidthRatio: Math.min(1, t.width / width), fillFromRight,
    rect: [left, top, width, height],
    opposingBars: oppositeSides(bars) && new Set(bars.map(label)).size >= 2,
    opposingPortraits: oppositeSides(portraits) && new Set(portraits.map(el => el.getAttribute("data-pm-fighter-portrait"))).size >= 2,
  };
})`;

const titleWorldOnly = `(() => {
  const style = document.createElement('style');
  style.setAttribute('data-pm-title-capture', '');
  style.textContent = 'body * { visibility: hidden !important } body canvas { visibility: visible !important }';
  document.head.append(style);
})()`;
const finishTitleWorld = `document.head.querySelector('style[data-pm-title-capture]')?.remove()`;

/** Uses composition-only screenshots for UI craft. Pure-canvas credibility is scored independently. */
export async function collectUiCraftFrames(options: {
  readonly viewport: ViewportId;
  readonly profile: PlaytestProfile;
  readonly seed: number;
  readonly evaluate: (script: string) => Promise<unknown>;
  readonly capture: () => Promise<Buffer | undefined>;
  readonly startGameplay?: (() => Promise<void>) | undefined;
  readonly replayRepresentativeAction?: ((probe: ExperienceProbe) => Promise<void>) | undefined;
  readonly verifiedCombatInput?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<{ viewports: UiCraftViewportInput[]; frames: CapturedUiCraftFrame[] }> {
  const { evaluate, capture, viewport, profile } = options;
  const inputs: UiCraftViewportInput[] = [];
  const frames: CapturedUiCraftFrame[] = [];
  const result = { viewports: inputs, frames };
  const hook = "window.__PRESSMAKE__";
  const read = async () => GameSnapshotSchema.safeParse(await evaluate(hook + "?.getSnapshot?.()")).data;
  const sameFrame = (a: GameSnapshot, b: GameSnapshot | undefined) => b && a.seed === b.seed && a.sceneId === b.sceneId && a.tick === b.tick && a.phase === b.phase;
  const frame = async (role: UiCraftFrame["role"], state: GameSnapshot) => {
    const png = await capture();
    if (!png || !sameFrame(state, await read())) return undefined;
    const captured = { role, png, sha256Hex: sha256Hex(png), tick: state.tick, seed: state.seed, sceneId: state.sceneId };
    frames.push(captured);
    return captured;
  };
  const readDom = async () => await evaluate(IN_PAGE_COLLECT_UI_CRAFT_FN) as CraftDom | undefined;
  const domInput = (dom: CraftDom | undefined, shot: CapturedUiCraftFrame, phase: string): UiCraftViewportInput => ({
    viewportId: viewport, phase, tick: shot.tick, screenshotSha256Hex: shot.sha256Hex,
    ...(dom?.probeDetected ? { textSamples: dom.textSamples, primaryControls: measurePrimaryControlPaint(dom.primaryControls, shot.png, dom.cssSize) } : {}),
  });
  const config = profile.fighterUiEvidence;
  const rigRequired = profile.engineId === "three-3d";
  const readActors = () => evaluate(`${readFighters}(${JSON.stringify(config?.fighterIds ?? [])})`) as
    Promise<{ projections: UiCraftFighterProjection[]; rig: ActorSample[] } | null>;
  const automaticSupported = await evaluate(`typeof ${hook}?.setAutomaticStep === "function"`) === true;
  try {
    if (automaticSupported) await evaluate(`${hook}.setAutomaticStep(false)`);
    if (profile.uiCraftProfile !== "fighting-ui-v1") {
      const state = await read();
      if (state) {
        const dom = await readDom();
        const shot = await frame(state.phase === "menu" ? "title" : "before-hit", state);
        if (shot) inputs.push(domInput(dom, shot, state.phase));
      }
      return result;
    }
    await evaluate(`${hook}?.restart?.(${JSON.stringify(options.seed)}, false)`);
    const menu = await read();
    if (menu?.phase !== "menu" || menu.seed !== options.seed) return result;
    const titleDom = await readDom();
    const title = await frame("title", menu);
    if (!title) return result;
    const titleInput = domInput(titleDom, title, "menu");
    inputs.push(titleInput);
    if (config && titleDom?.probeDetected) {
      const projected = rigRequired ? (await readActors())?.projections : menu.objects.flatMap((obj) => {
        if (!config.fighterIds.includes(obj.objectId) || !obj.screenBounds) return [];
        const r = obj.screenBounds;
        return [{ actorId: obj.objectId, rectCss: [r.x * titleDom.cssSize[0], r.y * titleDom.cssSize[1], r.w * titleDom.cssSize[0], r.h * titleDom.cssSize[1]] as CssRectTuple }];
      });
      if (projected?.length === 2) {
        let world: CapturedUiCraftFrame | undefined;
        try {
          await evaluate(titleWorldOnly);
          world = await frame("title-world", menu);
        } finally {
          await evaluate(finishTitleWorld).catch(() => {});
        }
        if (world) inputs[0] = { ...titleInput, titleOcclusion: {
          viewportId: viewport, tick: menu.tick, screenshotSha256Hex: title.sha256Hex,
          fighters: projected, opaqueOverlays: titleDom.opaqueOverlays, cssSize: titleDom.cssSize,
          compositedPng: title.png, worldOnlyPng: world.png,
        } };
      }
    }
    if (!config || !options.startGameplay || !automaticSupported) return result;
    await options.startGameplay();
    const initial = await read();
    if (initial?.phase !== "playing" || initial.seed !== menu.seed || initial.sceneId !== menu.sceneId) return result;
    const initialDom = await readDom();
    const beforeShot = await frame("before-hit", initial);
    if (!beforeShot) return result;
    const playingInput = { ...domInput(initialDom, beforeShot, "playing"), rigRequired };
    inputs.push(playingInput);
    const probe = profile.experienceProbe;
    const preset = profile.viewports.find((view) => view.id === viewport);
    const initialHp = initial.metrics[config.defenderHpMetric];
    if (!options.verifiedCombatInput || !options.replayRepresentativeAction || !probe || !preset || typeof initialHp !== "number") return result;
    const getHud = () => evaluate(`${readFighterHud}(${JSON.stringify(config.defenderHudId)})`) as Promise<HudSample | null>;
    const beforeHud = await getHud();
    const activePoses = new Map<number, ActorSample[]>();
    let hold: { state: GameSnapshot; shot: CapturedUiCraftFrame; hud: HudSample | null } | undefined;
    let settled: { state: GameSnapshot; shot: CapturedUiCraftFrame; hud: HudSample | null } | undefined;
    let replayActive = true;
    const replay = options.replayRepresentativeAction(probe).then(() => true, () => false).finally(() => { replayActive = false; });
    let lastState: GameSnapshot | undefined;
    try {
      const budget = Math.min(360, Math.ceil((replayControlDuration(probe, preset) + 700) / 16));
      for (let count = 0; count < budget; count++) {
        options.signal?.throwIfAborted();
        await evaluate(`${hook}.step(1)`);
        const active = await read();
        if (active?.phase !== "playing" || active.seed !== initial.seed || active.sceneId !== initial.sceneId || active.tick <= (lastState ?? initial).tick) break;
        lastState = active;
        const hp = active.metrics[config.defenderHpMetric];
        if (!hold && typeof hp === "number" && hp < initialHp) {
          const hud = await getHud();
          const shot = await frame("hold", active);
          if (shot) hold = { state: active, shot, hud };
        }
        if (hold && rigRequired && active.tick - hold.state.tick < 18 && (active.tick - hold.state.tick) % 3 === 0) {
          const actors = await readActors();
          if (actors?.rig.length === 2) activePoses.set(active.tick, actors.rig);
        }
        if (hold && !settled && active.tick - hold.state.tick >= 27) {
          const hud = await getHud();
          const shot = await frame("settled", active);
          if (shot) settled = { state: active, shot, hud };
        }
        if (settled && !replayActive) break;
        if (!hold && !replayActive) break;
        await evaluate("new Promise(resolve => setTimeout(resolve, 16))");
      }
    } finally {
      if (replayActive) await evaluate(`${hook}.setAutomaticStep(true)`).catch(() => {});
    }
    if (!(await replay) || !hold || !settled) return result;

    await evaluate(`${hook}.setAutomaticStep(false); ${hook}.restart(${JSON.stringify(options.seed)}, true); ${hook}.step(${hold.state.tick});`);
    const idle = await read();
    if (!idle || idle.tick !== hold.state.tick || idle.seed !== hold.state.seed || idle.sceneId !== hold.state.sceneId ||
        idle.metrics[config.defenderHpMetric] !== initialHp) return result;
    const sampleRig = new Map<string, UiCraftActorRigDiagnostic>();
    let idleTick = idle.tick;
    for (const [tick, activeActors] of activePoses) {
      if (tick > idleTick) await evaluate(`${hook}.step(${tick - idleTick})`);
      const comparison = await read();
      if (!comparison || comparison.tick !== tick || comparison.seed !== idle.seed || comparison.sceneId !== idle.sceneId) break;
      idleTick = tick;
      const idleActors = (await readActors())?.rig;
      for (const actor of activeActors) {
        const baseline = idleActors?.find((item) => item.actorId === actor.actorId);
        if (!baseline || baseline.meshId !== actor.meshId || baseline.pose.length !== actor.pose.length) continue;
        let deformation = 0;
        for (let i = 0; i + 2 < actor.pose.length; i += 3) {
          deformation = Math.max(deformation, Math.hypot(
            actor.pose[i]! - baseline.pose[i]!, actor.pose[i + 1]! - baseline.pose[i + 1]!, actor.pose[i + 2]! - baseline.pose[i + 2]!,
          ));
        }
        sampleRig.set(actor.actorId, {
          actorId: actor.actorId, role: "fighter", required: true, hasSkinBinding: Boolean(actor.meshId && actor.pose.length),
          jointCount: actor.jointCount, activeSource: actor.meshId ? "vertex-sampled" : "procedural-root",
          maxSkinnedVertexDisplacementRatio: Math.max(sampleRig.get(actor.actorId)?.maxSkinnedVertexDisplacementRatio ?? 0, deformation / Math.max(actor.height, 0.01)),
        });
      }
    }
    const toHpSample = (shot: CapturedUiCraftFrame, hud: HudSample | null): UiCraftHpFrameSample => {
      const css = initialDom?.cssSize;
      const decoded = decodeStandardPngRgba(shot.png);
      const hpBarRectPx = css && hud?.rect.map((value, i) => value * (i % 2 ? decoded.height / css[1] : decoded.width / css[0])) as CssRectTuple | undefined;
      return {
        tick: shot.tick, pngBytes: shot.png, screenshotSha256Hex: shot.sha256Hex,
        currentWidthRatio: hud?.currentWidthRatio ?? 0, trailWidthRatio: hud?.trailWidthRatio ?? 0,
        ...(hud ? { fillFromRight: hud.fillFromRight } : {}), ...(hpBarRectPx ? { hpBarRectPx } : {}),
      };
    };
    inputs[inputs.length - 1] = {
      ...playingInput, tick: hold.shot.tick, screenshotSha256Hex: hold.shot.sha256Hex,
      fighterHudTrace: {
        viewportId: viewport,
        hasOpposingHpBars: Boolean(beforeHud?.opposingBars && hold.hud?.opposingBars && settled.hud?.opposingBars),
        hasOpposingPortraits: Boolean(beforeHud?.opposingPortraits && hold.hud?.opposingPortraits && settled.hud?.opposingPortraits),
        beforeHit: toHpSample(beforeShot, beforeHud), holdFrame: toHpSample(hold.shot, hold.hud), settledFrame: toHpSample(settled.shot, settled.hud),
      },
      ...(sampleRig.size === 2 ? { actorRigDiagnostics: [...sampleRig.values()] } : {}),
    };
  } catch (error) {
    if (options.signal?.aborted || (error as Error).name === "AbortError") throw error;
    // Incomplete measurements keep the strict report unverified.
  } finally {
    if (automaticSupported) await evaluate(`${hook}.setAutomaticStep(true)`).catch(() => {});
  }
  return result;
}
