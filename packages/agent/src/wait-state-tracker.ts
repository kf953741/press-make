import type { RuntimeEvent } from "@pressmake/protocol";

export type AgentWaitPhase = "provider" | "tool" | "approval";

export const DEFAULT_WAIT_QUIET_MS = 20_000;
export const DEFAULT_WAIT_EXTENDED_MS = 150_000;

export interface AgentWaitStateTrackerOptions {
  attemptId: string;
  emit: (ev: RuntimeEvent) => void;
  quietMs?: number;
  extendedMs?: number;
}

/**
 * Shared non-destructive silence tracker for all coding sessions (ACP, Codex, Claude Code, BYOK).
 * Emits at most two progressive `agent_wait_state` notices per quiet stretch (`quiet` at 20s,
 * `extended` at 150s) and clears immediately when real progress arrives or the turn finishes.
 * Never cancels or kills the underlying agent turn.
 */
export class AgentWaitStateTracker {
  private readonly attemptId: string;
  private readonly emit: (ev: RuntimeEvent) => void;
  private readonly quietMs: number;
  private readonly extendedMs: number;
  private phase: AgentWaitPhase = "provider";
  private active = false;
  private disposed = false;
  private emittedState: "none" | "quiet" | "extended" = "none";
  private lastProgressAt = 0;
  private quietTimer: NodeJS.Timeout | undefined;
  private extendedTimer: NodeJS.Timeout | undefined;

  constructor(options: AgentWaitStateTrackerOptions) {
    this.attemptId = options.attemptId;
    this.emit = options.emit;
    this.quietMs = Math.max(1, options.quietMs ?? DEFAULT_WAIT_QUIET_MS);
    this.extendedMs = Math.max(this.quietMs + 1, options.extendedMs ?? DEFAULT_WAIT_EXTENDED_MS);
  }

  start(initialPhase: AgentWaitPhase = "provider"): void {
    if (this.disposed) return;
    this.active = true;
    this.phase = initialPhase;
    this.emittedState = "none";
    this.lastProgressAt = Date.now();
    this.armTimers();
  }

  noteProgress(nextPhase?: AgentWaitPhase): void {
    if (this.disposed || !this.active) return;
    if (nextPhase) this.phase = nextPhase;
    this.lastProgressAt = Date.now();
    this.clearTimers();
    if (this.emittedState !== "none") {
      this.emittedState = "none";
      this.emit({
        type: "agent_wait_state",
        attemptId: this.attemptId,
        state: "clear",
        phase: this.phase,
        silentForMs: 0,
        timestamp: new Date().toISOString(),
      });
    }
    this.armTimers();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.active = false;
    this.clearTimers();
    if (this.emittedState !== "none") {
      this.emittedState = "none";
      this.emit({
        type: "agent_wait_state",
        attemptId: this.attemptId,
        state: "clear",
        phase: this.phase,
        silentForMs: 0,
        timestamp: new Date().toISOString(),
      });
    }
  }

  private clearTimers(): void {
    if (this.quietTimer) {
      clearTimeout(this.quietTimer);
      this.quietTimer = undefined;
    }
    if (this.extendedTimer) {
      clearTimeout(this.extendedTimer);
      this.extendedTimer = undefined;
    }
  }

  private armTimers(): void {
    this.clearTimers();
    this.quietTimer = setTimeout(() => {
      if (this.disposed || !this.active) return;
      this.emittedState = "quiet";
      this.emit({
        type: "agent_wait_state",
        attemptId: this.attemptId,
        state: "quiet",
        phase: this.phase,
        silentForMs: Math.max(this.quietMs, Date.now() - this.lastProgressAt),
        timestamp: new Date().toISOString(),
      });
    }, this.quietMs);
    this.quietTimer.unref?.();

    this.extendedTimer = setTimeout(() => {
      if (this.disposed || !this.active) return;
      this.emittedState = "extended";
      this.emit({
        type: "agent_wait_state",
        attemptId: this.attemptId,
        state: "extended",
        phase: this.phase,
        silentForMs: Math.max(this.extendedMs, Date.now() - this.lastProgressAt),
        timestamp: new Date().toISOString(),
      });
    }, this.extendedMs);
    this.extendedTimer.unref?.();
  }
}
