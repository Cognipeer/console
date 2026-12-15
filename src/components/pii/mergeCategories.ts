/**
 * Category map of a policy after its engine changes.
 *
 * The two engines share about 25 category ids. For those, the policy's own on/off setting is kept;
 * ids that exist only in the old engine are dropped; ids that exist only in the new engine get that
 * engine's default. `nextDefaults` is the new engine's full defaults map (its keys are the new catalog).
 */
export function mergeCategoriesForEngine(
  current: Record<string, boolean>,
  nextDefaults: Record<string, boolean>,
): Record<string, boolean> {
  const merged: Record<string, boolean> = {};
  for (const [id, fallback] of Object.entries(nextDefaults)) {
    merged[id] = typeof current[id] === 'boolean' ? current[id] : fallback;
  }
  return merged;
}
