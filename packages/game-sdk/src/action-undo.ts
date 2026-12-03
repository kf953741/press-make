/**
 * Local history for reversible, discrete puzzle moves. Store compact rule
 * state only, not an entire Three scene, clocks, network or save side effects.
 * The game still decides if a move is legal and explicitly restores the state.
 */
export function createGameUndoHistory<State>(capacity = 12) {
  const limit = Number.isFinite(capacity) ? Math.min(50, Math.max(1, Math.floor(capacity))) : 12;
  const history: State[] = [];
  return {
    get canUndo(): boolean { return history.length > 0; },
    get size(): number { return history.length; },
    /** Call immediately before applying a validated action that changes rule state. */
    rememberBeforeMove(state: State): void {
      const copy = structuredClone(state);
      if (history.length === limit) history.shift();
      history.push(copy);
    },
    /** Follow by redrawing/animating from rule state; do not undo unrelated settings or records. */
    undo(): State | undefined { return history.pop(); },
    /** Clear at a new game or any boundary that this game's rules cannot undo. */
    clear(): void { history.length = 0; },
  };
}
