import { nextSetId } from "./set-ids";

describe("nextSetId", () => {
  it("starts at 1 when the form has no sets", () => {
    expect(nextSetId([])).toBe(1);
  });

  it("is one past the highest live id, not the set count", () => {
    // A later session's two sets are 3 and 4. Counting them would yield 3
    // and overwrite set 3 on approve.
    expect(nextSetId([{ setId: 3 }, { setId: 4 }])).toBe(5);
    expect(nextSetId([{ setId: 11 }])).toBe(12);
  });
});
