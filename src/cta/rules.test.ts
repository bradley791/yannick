import { describe, expect, test } from "bun:test";
import { toRank } from "./rules.ts";
import { DEFAULT_WEIGHTS } from "./types.ts";

describe("toRank", () => {
  const scale = DEFAULT_WEIGHTS.rankScale;

  test("is absolute, not relative to the queue", () => {
    // The same score must yield the same rank on a busy day and a quiet one.
    expect(toRank(130, scale)).toBe(toRank(130, scale));
    expect(toRank(46, scale)).toBe(3);
    expect(toRank(166, scale)).toBe(9);
  });

  test("clamps to 1..10", () => {
    expect(toRank(0, scale)).toBe(1);
    expect(toRank(-50, scale)).toBe(1);
    expect(toRank(9_999, scale)).toBe(10);
  });

  test("is monotonic in score", () => {
    let previous = 0;
    for (let s = 0; s <= 200; s += 5) {
      const r = toRank(s, scale);
      expect(r).toBeGreaterThanOrEqual(previous);
      previous = r;
    }
  });

  test("survives a nonsense scale rather than dividing by zero", () => {
    expect(toRank(100, 0)).toBe(1);
    expect(toRank(100, -1)).toBe(1);
  });
});

describe("priority weights", () => {
  test("Urgent outranks High outranks Medium outranks Low", () => {
    const p = DEFAULT_WEIGHTS.priority;
    expect(p[1]!).toBeGreaterThan(p[2]!);
    expect(p[2]!).toBeGreaterThan(p[3]!);
    expect(p[3]!).toBeGreaterThan(p[4]!);
  });

  test("unset priority contributes nothing rather than counting as lowest", () => {
    // Linear uses 0 for "no priority", which is not the same as Low.
    expect(DEFAULT_WEIGHTS.priority[0]).toBe(0);
    expect(DEFAULT_WEIGHTS.priority[4]).toBeGreaterThan(0);
  });

  test("priority is heavy enough to reorder work", () => {
    // Urgent must outweigh the gap between adjacent verbs, or it is decorative.
    const urgent = DEFAULT_WEIGHTS.priority[1]!;
    expect(urgent).toBeGreaterThan(DEFAULT_WEIGHTS.verb.MERGE - DEFAULT_WEIGHTS.verb.FIX_CI);
    expect(urgent).toBeGreaterThan(DEFAULT_WEIGHTS.stalenessMax);
  });

  test("but an Urgent label still does not outrank a person waiting on you", () => {
    // A Low-priority review request must beat an Urgent ticket nobody is
    // blocked on: REVIEW_PR + Low vs START_TICKET + Urgent.
    const w = DEFAULT_WEIGHTS;
    expect(w.verb.REVIEW_PR + w.priority[4]!).toBeGreaterThan(
      w.verb.START_TICKET + w.priority[1]!,
    );
  });
});

describe("deadlines", () => {
  const w = DEFAULT_WEIGHTS;

  test("a deadline outweighs every other single factor", () => {
    // It has to, or a low-weight verb buries work that is due tomorrow.
    expect(w.deadline.within24h).toBeGreaterThan(w.priority[1]!);
    expect(w.deadline.within24h).toBeGreaterThan(w.stalenessMax);
    expect(w.deadline.overdue).toBeGreaterThan(w.deadline.within24h);
  });

  test("closer deadlines always score higher", () => {
    const d = w.deadline;
    expect(d.overdue).toBeGreaterThan(d.within24h);
    expect(d.within24h).toBeGreaterThan(d.within72h);
    expect(d.within72h).toBeGreaterThan(d.within7d);
    expect(d.within7d).toBeGreaterThan(d.later);
  });

  test("the rank floor puts imminent work near the top on its own", () => {
    // START_TICKET is the weakest verb; even so, due-tomorrow must not sink.
    const scoreWithoutFloor = w.verb.START_TICKET + w.priority[2]! + w.deadline.within24h;
    expect(toRank(scoreWithoutFloor, w.rankScale)).toBeLessThan(w.deadlineRankFloor.within24h);
    expect(w.deadlineRankFloor.within24h).toBe(9);
    expect(w.deadlineRankFloor.overdue).toBe(10);
  });
});

describe("queue ordering", () => {
  test("the displayed rank is what orders the list", () => {
    // A floored item scores less than an unfloored one but must still sit above
    // it, or the number on screen contradicts the position.
    const items = [
      { rank: 7, score: 127 },
      { rank: 9, score: 125 },
      { rank: 7, score: 100 },
    ];
    const sorted = [...items].sort((a, b) => b.rank - a.rank || b.score - a.score);
    expect(sorted.map((i) => i.rank)).toEqual([9, 7, 7]);
    expect(sorted[1]!.score).toBe(127);
  });
});
