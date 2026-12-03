import { describe, expect, it } from "vitest";
import { createGameUndoHistory } from "./action-undo.js";

describe("discrete game undo history", () => {
  it("takes an independent before-image and does not rewind more than the retained moves", () => {
    const undo = createGameUndoHistory<{ plates: number[]; score: number }>(2);
    const state = { plates: [0, 0], score: 0 };
    expect(undo.canUndo).toBe(false);
    undo.rememberBeforeMove(state);
    state.plates[0] = 1;
    state.score = 10;
    undo.rememberBeforeMove(state);
    state.plates[1] = 2;
    state.score = 20;
    undo.rememberBeforeMove(state);
    state.plates[0] = 2;
    state.score = 30;
    expect(undo.canUndo).toBe(true);
    const last = undo.undo()!;
    expect(last).toEqual({ plates: [1, 2], score: 20 });
    last.plates[0] = 9;
    expect(undo.undo()).toEqual({ plates: [1, 0], score: 10 });
    expect(undo.undo()).toBeUndefined();
    expect(undo.canUndo).toBe(false);
  });

  it("leaves history intact if a snapshot cannot be cloned and full reset clears it", () => {
    const undo = createGameUndoHistory<unknown>(1);
    undo.rememberBeforeMove({ moves: 2 });
    expect(() => undo.rememberBeforeMove({ handler: () => {} })).toThrow();
    expect(undo.size).toBe(1);
    expect(undo.undo()).toEqual({ moves: 2 });
    undo.rememberBeforeMove({ moves: 3 });
    undo.clear();
    expect(undo.canUndo).toBe(false);
  });
});
