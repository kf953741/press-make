export interface CheckpointRetryMessage {
  /** What physically happened, not an ungrounded generic failure. */
  reason: string;
  /** Which real action resumes play, phrased for the current input device. */
  retryAction: string;
  /** Optional truthful description of the progress the checkpoint kept. */
  keptProgress?: string;
}

/**
 * An accessible retry/status slot, intentionally independent of simulation.
 * Mount the host once. Update only on an actual rejected/retryable transition.
 * Keep the reason available while the game awaits deliberate retry input.
 */
export function createCheckpointRetryNotice(host: Pick<HTMLElement, "textContent" | "setAttribute">) {
  host.setAttribute("role", "status");
  host.setAttribute("aria-atomic", "true");
  function render(text: string): void {
    if (host.textContent !== text) host.textContent = text;
  }
  render("");
  function reset(): void { render(""); }
  return {
    show(message: CheckpointRetryMessage): void {
      render([message.reason, message.keptProgress, message.retryAction]
        .flatMap((value) => value?.trim() ? [value.trim()] : []).join(" · "));
    },
    /** Call after the retry actually begins, never merely on a timer or hover. */
    retryStarted: reset,
    /** A full run restart discards any old notice. */
    reset,
  };
}
