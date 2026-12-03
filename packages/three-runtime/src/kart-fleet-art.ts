import * as THREE from "three";
import { loadActorWithContract } from "./actor-loader.js";
import { createHeroPresentation, type HeroPresentationHandle, type HeroPresentationOptions } from "./hero-presentation.js";

/** For pre-posed imported art, supplied landmarks are in the original asset's coordinates. */
export interface PosedKartDriverFit {
  readonly seatedHeightMeters: number;
  readonly pelvisAnchor: readonly [number, number, number];
  /** Rotation needed to make the driver face the kart's -Z axis. */
  readonly yawRadians?: number;
}

/** Align the source pelvis to the seat; scale by measured seated height, not by source units. */
export function fitPosedKartDriver(driver: THREE.Object3D, fit: PosedKartDriverFit): THREE.Group {
  const { seatedHeightMeters, pelvisAnchor, yawRadians = 0 } = fit;
  if (!Number.isFinite(seatedHeightMeters) || seatedHeightMeters < .15 || seatedHeightMeters > 2.5 ||
      !Number.isFinite(yawRadians) || pelvisAnchor.length !== 3 || !pelvisAnchor.every(Number.isFinite)) {
    throw new Error("Invalid pre-posed kart driver fit");
  }
  if (driver.parent) throw new Error("Pre-posed kart driver source must be a detached asset root");
  const bounds = new THREE.Box3().setFromObject(driver, true);
  const height = bounds.max.y - bounds.min.y;
  const pelvis = new THREE.Vector3(...pelvisAnchor);
  if (!nodeVisibleWithMesh(driver) || !Number.isFinite(height) || height <= 1e-5 ||
      !bounds.clone().expandByScalar(height * .02).containsPoint(pelvis)) {
    throw new Error("Pre-posed kart driver needs visible geometry and a pelvis landmark inside its bounds");
  }
  const fitRoot = new THREE.Group();
  fitRoot.name = "PosedKartDriverFit";
  const scale = seatedHeightMeters / height;
  fitRoot.rotation.y = yawRadians;
  fitRoot.scale.setScalar(scale);
  fitRoot.position.copy(pelvis.applyAxisAngle(new THREE.Vector3(0, 1, 0), yawRadians).multiplyScalar(-scale));
  fitRoot.add(driver);
  const pivot = new THREE.Group();
  pivot.name = "PosedKartDriver";
  pivot.add(fitRoot);
  return pivot;
}

/** Independently sourced, replaceable visual assets. Does not own physics, rank, or controls. */
export interface KartFleetRacerOptions extends Pick<HeroPresentationOptions,
  "look" | "lighting" | "vehicleLights" | "outline" | "contactShadowOpacity" | "contract"> {
  readonly bodyUrl: string;
  readonly driverUrl: string;
  readonly objectId: string;
  readonly role: "player" | "rival";
  /** Explicit visual-only policy for a pre-posed GLB without independent animation pivots. */
  readonly posedDriver?: PosedKartDriverFit;
  readonly signal?: AbortSignal;
  /** Optional visual-only shell. `bodyUrl` supplies the axle/seat donor, not a second visible body. */
  readonly shell?: {
    readonly glbUrl: string;
    readonly lengthMeters: number;
    readonly yawRadians?: number;
    readonly groundClearanceMeters?: number;
    readonly seatOffset?: readonly [number, number, number];
  };
}

const nodeVisibleWithMesh = (root: THREE.Object3D): boolean => {
  let found = false;
  root.traverseVisible(object => { found ||= (object as THREE.Mesh).isMesh === true; });
  return found;
};

/** Refuse malformed art rather than silently substituting a generic driver or vehicle. */
export function inspectKartFleetPair(body: THREE.Object3D, driver: THREE.Object3D, policy: "articulated" | "posed" = "articulated"): string[] {
  const issues: string[] = [];
  const one = (root: THREE.Object3D, name: string) => {
    const matches: THREE.Object3D[] = [];
    root.traverse(n => { if (n.name.toLowerCase() === name.toLowerCase()) matches.push(n); });
    return matches.length === 1 ? matches[0] : undefined;
  };
  for (const id of ["wheel_fl", "wheel_fr", "wheel_rl", "wheel_rr"]) {
    const wheel = one(body, id);
    if (!wheel || !nodeVisibleWithMesh(wheel)) issues.push(`missing-wheel:${id}`);
  }
  if (!one(body, "Socket_Seat")) issues.push("missing-seat-socket");
  if (policy === "posed") {
    if (!nodeVisibleWithMesh(driver)) issues.push("missing-posed-driver-mesh");
  } else {
    const torso = one(driver, "Driver_torso"), head = one(driver, "Driver_helmet");
    if (!torso || !head || torso === head || !nodeVisibleWithMesh(head)) issues.push("missing-articulated-driver");
  }
  return issues;
}

export async function loadKartFleetRacer(
  scene: THREE.Scene, options: KartFleetRacerOptions,
): Promise<HeroPresentationHandle> {
  options.signal?.throwIfAborted();
  if (options.bodyUrl === options.driverUrl) throw new Error("Kart and driver require separate asset URLs");
  const body = loadActorWithContract({ glbUrl: options.bodyUrl, bindHumanoidPose: false,
    ...(options.contract ? { contract: options.contract } : {}) });
  const driver = loadActorWithContract({ glbUrl: options.driverUrl, bindHumanoidPose: false });
  const replacement = options.shell ? loadActorWithContract({ glbUrl: options.shell.glbUrl, bindHumanoidPose: false }) : undefined;
  let restoreDonor: (() => void) | undefined;
  let presentation: HeroPresentationHandle | undefined;
  let posedRoot: THREE.Group | undefined;
  try {
    const [b, d, shell] = await Promise.all([body.ready, driver.ready, replacement?.ready]);
    options.signal?.throwIfAborted();
    if (b.status !== "loaded" || d.status !== "loaded") throw new Error("Kart body or driver GLB failed to load");
    const issues = inspectKartFleetPair(b.root, d.root, options.posedDriver ? "posed" : "articulated");
    if (issues.length) throw new Error(`Kart art contract: ${issues.join(", ")}`);
    const { look, lighting, role, objectId, vehicleLights, outline, contactShadowOpacity, contract } = options;
    if (options.shell) {
      if (shell?.status !== "loaded") throw new Error("Replacement kart shell GLB failed to load");
      restoreDonor = mountKartShell(b.root, shell.root, options.shell);
    }
    if (options.posedDriver) {
      // The asset loader owns an identity wrapper until a consumer mounts its visual root.
      driver.container.remove(d.root);
      posedRoot = fitPosedKartDriver(d.root, options.posedDriver);
    }
    const mounted = createHeroPresentation(scene, {
      model: b.root, objectId, assetKind: "vehicle", preserveAuthoredMaterials: true,
      driver: { model: posedRoot ?? d.root, autoFit: false, scale: 1, baseLean: 0,
        ...(posedRoot ? { rigPolicy: "whole-body" as const } : {}) },
      wheelFallback: "none",
      ...(contract && !options.shell ? { contract } : {}),
      ...(look ? { look } : {}), ...(lighting ? { lighting } : {}),
      ...(vehicleLights !== undefined ? { vehicleLights } : {}),
      ...(outline !== undefined ? { outline } : {}),
      ...(contactShadowOpacity !== undefined ? { contactShadowOpacity } : {}),
    });
    presentation = mounted;
    if (!mounted.wheelRig.articulated ||
      mounted.wheelRig.frontWheelCount !== 2 || mounted.wheelRig.rearWheelCount !== 2) {
      throw new Error("Kart art contract: wheel nodes did not bind to both axles");
    }
    mounted.root.userData.pressmakeRole = role;
    mounted.root.userData.pressmakeDriverArticulation = posedRoot ? "whole-body-only" : "named-head-and-torso";
    let disposed = false;
    const handle: HeroPresentationHandle = {
      ...mounted,
      get ready() { return Promise.resolve(handle); },
      get wheelRig() { return mounted.wheelRig; },
      get driverHandle() { return mounted.driverHandle; },
      dispose() {
        if (disposed) return;
        disposed = true;
        mounted.dispose();
        // Driver geometries/materials belong to this loader. The mount owns only the wrapper.
        restoreDonor?.();
        replacement?.dispose();
        driver.dispose();
        body.dispose();
      },
    };
    return handle;
  } catch (error) {
    presentation?.dispose();
    restoreDonor?.();
    replacement?.dispose();
    driver.dispose();
    body.dispose();
    throw error;
  }
}

/** In-memory mount only: the imported GLB is never rewritten or decimated. */
export function mountKartShell(
  donor: THREE.Group, shell: THREE.Group, opts: NonNullable<KartFleetRacerOptions["shell"]>,
): () => void {
  const clearance = opts.groundClearanceMeters ?? 0.1;
  const yaw = opts.yawRadians ?? 0;
  if (!Number.isFinite(opts.lengthMeters) || opts.lengthMeters <= 0 || opts.lengthMeters > 20 ||
      !Number.isFinite(clearance) || clearance < 0 || clearance > 2 || !Number.isFinite(yaw) ||
      opts.seatOffset?.some(v => !Number.isFinite(v))) throw new Error("Invalid replacement kart shell fit");
  const transform = new THREE.Group();
  transform.rotation.y = yaw;
  transform.add(shell);
  const bounds = new THREE.Box3().setFromObject(transform);
  const length = bounds.max.z - bounds.min.z;
  if (bounds.isEmpty() || !Number.isFinite(length) || length <= 0.00001) {
    shell.removeFromParent();
    throw new Error("Replacement kart shell has invalid measured bounds");
  }
  const scale = opts.lengthMeters / length;
  const center = bounds.getCenter(new THREE.Vector3()).multiplyScalar(scale);
  transform.scale.setScalar(scale);
  transform.position.set(-center.x, clearance - bounds.min.y * scale, -center.z);

  const wheels = new Set<THREE.Object3D>();
  donor.traverse(n => { if (/^wheel_[fr][lr]$/i.test(n.name)) wheels.add(n); });
  const keep = new Set<THREE.Object3D>();
  for (const wheel of wheels) wheel.traverse(n => keep.add(n));
  // A prefix-bearing rim/wheel parent remains valid if a custom GLB has nested parts.
  for (const rotor of wheels) for (let p = rotor.parent; p; p = p.parent) keep.add(p);
  const cuts: Array<{ node: THREE.Object3D; parent: THREE.Object3D }> = [];
  donor.traverse((n) => {
    if ((n as THREE.Mesh).isMesh && !keep.has(n) && n.parent) {
      let nested = false;
      for (let p: THREE.Object3D | null = n.parent; p && p !== donor; p = p.parent) {
        if ((p as THREE.Mesh).isMesh && !keep.has(p)) { nested = true; break; }
      }
      if (!nested) cuts.push({node:n,parent:n.parent});
    }
  });
  let seat: THREE.Object3D | undefined;
  donor.traverse(n => { if (n.name.toLowerCase() === "socket_seat") seat = n; });
  const seatParent = seat?.parent;
  if (seat?.matrixAutoUpdate) seat.updateMatrix();
  const seatMatrix = seat?.matrix.clone();
  if (seat) {
    donor.attach(seat);
    if (opts.seatOffset) seat.position.set(...opts.seatOffset);
  }
  for (const cut of cuts) cut.node.removeFromParent();
  donor.add(transform);
  transform.updateWorldMatrix(true, true);
  return () => {
    shell.removeFromParent();
    transform.removeFromParent();
    for (const cut of cuts) cut.parent.add(cut.node);
    if (seat && seatParent && seatMatrix) {
      seatParent.add(seat);
      seat.matrix.copy(seatMatrix);
      seat.matrix.decompose(seat.position, seat.quaternion, seat.scale);
      seat.matrixWorldNeedsUpdate = true;
    }
  };
}
