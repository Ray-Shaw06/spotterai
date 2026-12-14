/**
 * Tests for fast set logging: a check tap saves what the row shows, never
 * overwrites typed values, and the stepper and rest-offer rules hold.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { fillSetFromHints, hintsFor, livePRs, restOfferEligible, stepFor, stepWeight } from "../logging-defaults.js";

test("hints prefer the progression target for weight, then last session", () => {
  assert.equal(hintsFor({ suggest: { weight: 107.5 }, prevSet: { weight: 105, reps: 5 } }).weight, 107.5);
  assert.equal(hintsFor({ prevSet: { weight: 105, reps: 5 } }).weight, 105);
  assert.equal(hintsFor({ prevSet: { weight: 105, reps: 5 } }).reps, 5);
});

test("hints are null when there is no history, and no hold default is invented", () => {
  const h = hintsFor({});
  assert.equal(h.weight, null);
  assert.equal(h.reps, null);
  assert.equal(h.durationSec, null);
});

test("a bodyweight previous set (weight 0 or blank) gives no weight hint", () => {
  assert.equal(hintsFor({ prevSet: { weight: 0, reps: 12 } }).weight, null);
  assert.equal(hintsFor({ prevSet: { weight: "", reps: 12 } }).weight, null);
});

test("filling an untouched set saves what the row showed", () => {
  const { set, filled } = fillSetFromHints({ weight: "", reps: "", done: false }, { weight: 105, reps: 5 });
  assert.equal(set.weight, "105");
  assert.equal(set.reps, "5");
  assert.deepEqual(filled, ["weight", "reps"]);
});

test("typed values are never overwritten, including a typed zero", () => {
  const { set, filled } = fillSetFromHints({ weight: "100", reps: "0", done: false }, { weight: 105, reps: 5 });
  assert.equal(set.weight, "100");
  assert.equal(set.reps, "0");
  assert.deepEqual(filled, []);
});

test("only fills fields the exercise actually logs", () => {
  const cardio = fillSetFromHints({ durationMin: "", distance: "", done: false }, { weight: 105, reps: 5 });
  assert.deepEqual(cardio.filled, []);
  assert.ok(!("weight" in cardio.set));
  const hold = fillSetFromHints({ weight: "", durationSec: "", done: false }, { weight: null, reps: 5, durationSec: 45 });
  assert.equal(hold.set.durationSec, "45");
  assert.ok(!("reps" in hold.set));
});

test("no hint means the field stays blank (bodyweight is not invented as a number)", () => {
  const { set, filled } = fillSetFromHints({ weight: "", reps: "", done: false }, { weight: null, reps: 8 });
  assert.equal(set.weight, "");
  assert.deepEqual(filled, ["reps"]);
});

test("does not mutate the set it was given", () => {
  const original = { weight: "", reps: "", done: false };
  fillSetFromHints(original, { weight: 105, reps: 5 });
  assert.deepEqual(original, { weight: "", reps: "", done: false });
});

test("stepper moves 2.5 kg or 5 lb", () => {
  assert.equal(stepFor("kg"), 2.5);
  assert.equal(stepFor("lb"), 5);
  assert.equal(stepWeight("100", 105, 1, "kg"), "102.5");
  assert.equal(stepWeight("100", 105, -1, "kg"), "97.5");
  assert.equal(stepWeight("135", 135, 1, "lb"), "140");
});

test("stepper starts from the placeholder when the box is empty", () => {
  assert.equal(stepWeight("", 105, 1, "kg"), "107.5");
  assert.equal(stepWeight("", null, 1, "kg"), "2.5");
});

test("stepper never goes below zero and zero reads as bodyweight", () => {
  assert.equal(stepWeight("2.5", null, -1, "kg"), "");
  assert.equal(stepWeight("", null, -1, "kg"), "");
});

test("stepper does not accumulate floating point error", () => {
  let w = "0";
  for (let i = 0; i < 7; i++) w = stepWeight(w, null, 1, "kg");
  assert.equal(w, "17.5");
});

test("the rest-notification offer waits until a workout has been finished", () => {
  assert.equal(restOfferEligible(0), false);
  assert.equal(restOfferEligible(undefined), false);
  assert.equal(restOfferEligible(1), true);
  assert.equal(restOfferEligible(12), true);
});

const squat = (...sets) => [{ name: "Back Squat", sets: sets.map(([weight, done]) => ({ weight, done })) }];

test("a finished set heavier than the prior best is a live PR", () => {
  const marks = livePRs(squat([105, true], [110, true]), { "Back Squat": 105 });
  assert.deepEqual([...marks], ["0:1"]);
});

test("matching the prior best is not a PR", () => {
  assert.equal(livePRs(squat([105, true]), { "Back Squat": 105 }).size, 0);
});

test("a set that is not done yet is never a PR", () => {
  assert.equal(livePRs(squat([120, false]), { "Back Squat": 105 }).size, 0);
});

test("within one session each set must beat the best so far", () => {
  const marks = livePRs(squat([107.5, true], [107.5, true], [110, true], [108, true]), { "Back Squat": 105 });
  assert.deepEqual([...marks], ["0:0", "0:2"]);
});

test("undoing the first PR hands the mark to the next heavier set", () => {
  const marks = livePRs(squat([107.5, false], [110, true]), { "Back Squat": 105 });
  assert.deepEqual([...marks], ["0:1"]);
});

test("an exercise with no history is not celebrated", () => {
  assert.equal(livePRs(squat([100, true]), {}).size, 0);
  assert.equal(livePRs(squat([100, true]), { "Back Squat": 0 }).size, 0);
});

test("cardio and blank or non-numeric weights never mark", () => {
  const ex = [
    { name: "Run", cardio: true, sets: [{ weight: 99, done: true }] },
    { name: "Back Squat", sets: [{ weight: "", done: true }, { weight: "abc", done: true }] },
  ];
  assert.equal(livePRs(ex, { Run: 5, "Back Squat": 105 }).size, 0);
});

test("marks are keyed per exercise so two lifts do not collide", () => {
  const ex = [
    { name: "Back Squat", sets: [{ weight: 110, done: true }] },
    { name: "Bench Press", sets: [{ weight: 85, done: true }] },
  ];
  const marks = livePRs(ex, { "Back Squat": 105, "Bench Press": 80 });
  assert.deepEqual([...marks].sort(), ["0:0", "1:0"]);
});
