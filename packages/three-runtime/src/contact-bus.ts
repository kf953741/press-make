export type SurfaceMaterial = "snow" | "sand" | "water" | "stone" | "ice" | "wood" | "grass" | "asphalt";

export type ContactEventKind =
  | "ground_carve"
  | "land"
  | "air_takeoff"
  | "boost_ignite"
  | "boost_tick"
  | "objective_hit"
  | "rescue_complete"
  | "hazard_hit";

export type Vec3Tuple = readonly [number, number, number];

export interface ContactEvent {
  readonly kind: ContactEventKind;
  readonly tick: number;
  readonly position: Vec3Tuple;
  readonly normal: Vec3Tuple;
  readonly velocity: Vec3Tuple;
  readonly speed: number;
  readonly surface: SurfaceMaterial;
  readonly intensity: number;
  readonly objectId?: string;
  readonly tag?: string;
  /** Combat identity and authoritative simulation tick for confirmed character hits. */
  readonly actionId?: string;
  readonly targetId?: string;
  readonly simTick?: number;
}

export type ContactEventListener = (event: ContactEvent) => void;

/**
 * Single authoritative contact/gameplay event bus shared by Physics, Animation/IK,
 * Surface Trails, Follow Camera, Contact VFX, and Layered Spatial Audio.
 * A single physical contact produces one canonical event consumed by every presentation layer.
 */
export class ContactBus {
  private readonly listeners = new Set<ContactEventListener>();
  private readonly history: ContactEvent[] = [];
  private totalEmitted = 0;
  private readonly maxHistory: number;

  constructor(maxHistory = 128) {
    this.maxHistory = Math.max(8, Math.floor(maxHistory));
  }

  subscribe(listener: ContactEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: ContactEvent): void {
    this.totalEmitted += 1;
    this.history.push(event);
    if (this.history.length > this.maxHistory) {
      this.history.shift();
    }
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  recent(limit = 32): readonly ContactEvent[] {
    if (limit <= 0) return [];
    return this.history.slice(-limit);
  }

  count(): number {
    return this.totalEmitted;
  }

  countByKind(kind: ContactEventKind): number {
    let n = 0;
    for (const ev of this.history) {
      if (ev.kind === kind) n += 1;
    }
    return n;
  }

  reset(): void {
    this.history.length = 0;
    this.totalEmitted = 0;
  }
}
