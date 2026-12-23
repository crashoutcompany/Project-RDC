// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { DailyPuzzle } from "@/lib/daily";

const PROGRESS_KEY = "rdc-daily-progress-v1";
const STATS_KEY = "rdc-daily-stats-v1";

const puzzle: DailyPuzzle = {
  id: "count:mariokart8:matches:mark",
  game: "mariokart8",
  metric: "matches",
  unit: "match wins",
  prompt: "How many match wins does Mark have?",
  kind: "count",
  member: "mark",
  answer: 20,
  dayKey: "2026-12-22",
  number: 52,
};

const domError = (name: string) => new DOMException("blocked", name);

/** The module keeps an in-memory store, so each test gets a fresh copy. */
async function setup() {
  vi.resetModules();
  const { useDailyProgress } = await import("./use-daily-progress");
  return renderHook(() => useDailyProgress(puzzle));
}

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe("useDailyProgress with working storage", () => {
  it("persists guesses to localStorage and restores them on reload", async () => {
    const first = await setup();
    act(() => first.result.current.addGuess("5"));
    expect(first.result.current.guesses).toEqual(["5"]);
    expect(JSON.parse(localStorage.getItem(PROGRESS_KEY)!)).toMatchObject({
      dayKey: puzzle.dayKey,
      guesses: ["5"],
    });
    first.unmount();

    const reloaded = await setup();
    expect(reloaded.result.current.guesses).toEqual(["5"]);
  });

  it("picks up changes from another tab", async () => {
    const { result } = await setup();
    act(() => {
      localStorage.setItem(
        PROGRESS_KEY,
        JSON.stringify({ dayKey: puzzle.dayKey, puzzleId: puzzle.id, guesses: ["7"] }),
      );
      window.dispatchEvent(new Event("storage"));
    });
    expect(result.current.guesses).toEqual(["7"]);
  });
});

describe("useDailyProgress when localStorage fails", () => {
  it("keeps guesses in memory when setItem throws QuotaExceededError", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw domError("QuotaExceededError");
    });
    const { result } = await setup();

    act(() => result.current.addGuess("5"));
    act(() => result.current.addGuess("9"));

    expect(result.current.guesses).toEqual(["5", "9"]);
    expect(localStorage.getItem(PROGRESS_KEY)).toBeNull();
  });

  it("still records a finished game in stats from memory", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw domError("QuotaExceededError");
    });
    const { result } = await setup();

    act(() => result.current.addGuess("20"));

    expect(result.current.guesses).toEqual(["20"]);
    expect(result.current.stats.played).toBe(1);
    expect(result.current.stats.won).toBe(1);
    // A finished game rejects further guesses.
    act(() => result.current.addGuess("3"));
    expect(result.current.guesses).toEqual(["20"]);
  });

  it("works when getItem and setItem both throw SecurityError", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw domError("SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw domError("SecurityError");
    });
    const { result } = await setup();
    expect(result.current.ready).toBe(true);
    expect(result.current.guesses).toEqual([]);

    act(() => result.current.addGuess("5"));
    act(() => result.current.addGuess("6"));

    expect(result.current.guesses).toEqual(["5", "6"]);
  });

  it("falls back to memory when only getItem throws after a successful write", async () => {
    const { result } = await setup();
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw domError("SecurityError");
    });

    act(() => result.current.addGuess("5"));

    expect(result.current.guesses).toEqual(["5"]);
  });

  it("returns to localStorage once a write succeeds again", async () => {
    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementationOnce(() => {
        throw domError("QuotaExceededError");
      });
    const { result } = await setup();

    act(() => result.current.addGuess("5"));
    expect(result.current.guesses).toEqual(["5"]);

    act(() => result.current.addGuess("6")); // storage works again
    expect(setItem).toHaveBeenCalledTimes(2);
    expect(result.current.guesses).toEqual(["5", "6"]);
    expect(JSON.parse(localStorage.getItem(PROGRESS_KEY)!).guesses).toEqual([
      "5",
      "6",
    ]);
    expect(localStorage.getItem(STATS_KEY)).toBeNull();
  });
});
