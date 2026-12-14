/**
 * Set ids are a global autoincrement, not 1..n within a session. A new set
 * must use an id the live session does not already have: `writeSessionTree`
 * treats a known id as an in-place rewrite, so colliding with a live set
 * replaces that set's matches instead of inserting a new one.
 */
export function nextSetId(sets: { setId: number }[]) {
  let max = 0;
  for (const set of sets) if (set.setId > max) max = set.setId;
  return max + 1;
}
