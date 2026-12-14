// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { useFieldArray, useForm } from "react-hook-form";
import { mk8SessionForm, mk8Set } from "@/test/fixtures";
import type { FormValues } from "./form-helpers";
import { hasChanges } from "@/lib/proposed-data";

/**
 * Ids `changedSetIds` would send to writeSessionTree: dirty remaining sets,
 * never the one that was removed (it is no longer in the values array).
 */
const namedSetIds = (
  values: FormValues["sets"],
  dirtySets: unknown,
): number[] | undefined => {
  if (!Array.isArray(dirtySets)) return undefined;
  return values
    .filter((_, index) => hasChanges(dirtySets[index]))
    .map((set) => set.setId);
};

describe("useFieldArray remove on sets", () => {
  const defaultValues = mk8SessionForm([
    mk8Set(1, { playerId: 1, playerName: "Mark" }),
    mk8Set(2, { playerId: 2, playerName: "Des" }),
    mk8Set(3, { playerId: 1, playerName: "Mark" }),
  ]);

  const setup = () =>
    renderHook(() => {
      const form = useForm<FormValues>({ defaultValues });
      const array = useFieldArray({ control: form.control, name: "sets" });
      return { form, array, dirtyFields: form.formState.dirtyFields };
    });

  it("reports per-index dirtyFields after a remove, never sets: true", () => {
    const { result } = setup();

    act(() => result.current.array.remove(1));

    const dirtySets = result.current.form.formState.dirtyFields.sets;
    const remaining = result.current.form.getValues("sets");

    expect(Array.isArray(dirtySets)).toBe(true);
    expect(dirtySets).not.toBe(true);
    expect(remaining.map((set) => set.setId)).toEqual([1, 3]);
    // The removed set is gone from values, so onlySetIds cannot name it.
    // Index 1 is dirty because set 3 shifted into set 2's slot.
    expect(namedSetIds(remaining, dirtySets)).toEqual([3]);
  });

  it("names no remaining set when the last set is removed", () => {
    const { result } = setup();

    act(() => result.current.array.remove(2));

    const dirtySets = result.current.form.formState.dirtyFields.sets;
    const remaining = result.current.form.getValues("sets");

    expect(remaining.map((set) => set.setId)).toEqual([1, 2]);
    expect(namedSetIds(remaining, dirtySets)).toEqual([]);
    expect(hasChanges(dirtySets)).toBe(true);
  });
});
