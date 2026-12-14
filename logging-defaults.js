/**
 * SpotterAI: defaults for fast set logging (pure)
 * ============================================================================
 * The set table shows last session's numbers as grey placeholder text. A
 * placeholder is not a value, so tapping the check on an untouched row used to
 * mark the set done with nothing saved. These helpers make what the row SHOWS
 * and what it SAVES the same thing, and keep the weight stepper honest.
 *
 * Nothing here touches the DOM, storage or the safety evaluator.
 */

/** One stepper press: 2.5 kg, or 5 lb. */
export function stepFor(unit) {
  return unit === "lb" ? 5 : 2.5;
}

function positive(n) {
  const v = Number(n);
  return Number.isFinite(v) && v > 0 ? v : null;
}

/**
 * The numbers a row shows as placeholders, picked the same way the markup
 * picks them: the auto-progression target wins for weight, then last session.
 * Duration gets NO invented default. The grey "30" on a hold is a hint for
 * the eye, not something we should save for the user.
 */
export function hintsFor({ suggest = null, prevSet = null } = {}) {
  return {
    weight: positive(suggest?.weight) ?? positive(prevSet?.weight),
    reps: positive(prevSet?.reps),
    durationSec: positive(prevSet?.durationSec),
  };
}

/**
 * Fill ONLY the empty fields of a set from the hints. A value the user typed,
 * even 0, is never replaced. Returns the fields it filled so the caller can
 * update the inputs it already drew.
 */
export function fillSetFromHints(set, hints) {
  const next = { ...set };
  const filled = [];
  for (const field of ["weight", "reps", "durationSec"]) {
    if (!(field in set)) continue; // this exercise does not log that field
    const empty = set[field] === "" || set[field] == null;
    const hint = hints?.[field];
    if (empty && hint != null) {
      next[field] = String(hint);
      filled.push(field);
    }
  }
  return { set: next, filled };
}

/**
 * One tap of the weight stepper. Starts from what the user typed, else from
 * the placeholder, else from zero. Never goes below zero, and zero means
 * bodyweight, so it comes back as an empty string.
 */
export function stepWeight(current, hint, direction, unit) {
  const typed = current !== "" && current != null ? Number(current) : null;
  const base = Number.isFinite(typed) ? typed : Number(hint) || 0;
  const next = Math.max(0, Math.round((base + (direction < 0 ? -1 : 1) * stepFor(unit)) * 100) / 100);
  return next === 0 ? "" : String(next);
}

/**
 * Ask about rest notifications only once the person has finished a workout.
 * The first session is the wrong moment for a permission prompt: it sits on
 * top of the set table while they are still learning it.
 */
export function restOfferEligible(finishedWorkouts) {
  return Number(finishedWorkouts) > 0;
}

/**
 * Which finished sets are a new personal best RIGHT NOW, while the workout is
 * still running. Same bar as the end-of-workout summary: a heavier top weight
 * than anything logged before. Two differences, both on purpose:
 *  - an exercise with no history is not a PR, the first time you log a lift is
 *    not a record, and celebrating it makes the real ones mean less;
 *  - within one session each set only counts if it beats the best so far, so
 *    a 105 then a 107.5 is two moments, and a repeat of 107.5 is none.
 * Returns a Set of "exerciseIndex:setIndex" keys. Recomputed from the session
 * every time, so undoing a set takes its mark away and nothing extra is saved.
 */
export function livePRs(exercises, priorBest) {
  const marks = new Set();
  (exercises || []).forEach((ex, ei) => {
    if (ex?.cardio) return;
    let best = Number(priorBest?.[ex?.name]) || 0;
    if (best <= 0) return;
    (ex.sets || []).forEach((s, si) => {
      const w = Number(s?.weight);
      if (s?.done && Number.isFinite(w) && w > best) {
        marks.add(`${ei}:${si}`);
        best = w;
      }
    });
  });
  return marks;
}
