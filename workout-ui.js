/**
 * SpotterAI — Workout session UI (Hevy-style)
 * ============================================================================
 * An active workout session: start empty / from a routine / from your AI plan,
 * add exercises from a searchable library, log each set (weight × reps with a
 * done check), see your "previous" numbers, run a live duration timer, then
 * Finish (saved + XP) or Discard. Plus routines and an expandable history.
 *
 * The in-progress session lives in a model object (+ a localStorage draft so a
 * refresh mid-workout doesn't lose it). Typing updates the model without
 * re-rendering, so inputs never lose focus; structural changes re-render.
 */

import { fillSetFromHints, hintsFor, livePRs, restOfferEligible, stepWeight } from "./logging-defaults.js";
import { addCustomExercise, addRoutine, addWorkout, deriveStats, getCustomExercises, getLoggedExerciseNames, getPainReports, getRoutines, getState, lastSetFor, removeEntry, removeRoutine, setHasWork, setsOf, setUnit, subscribe, suggestProgression, updateCustomExercise, updateWorkout,
  BACKFILL_MAX_DAYS,
  dateDaysAgo,
  isBackfillDate,
  repeatLastWorkout,
} from "./tracker-store.js";
import { findExercise, isCardio, isTimeBased, searchExercises } from "./exercises.js";
import { classifyExercise } from "./ai.js";
import { epley1RM } from "./progression.js";
import { store } from "./store.js";
import { buildWorkoutSummary } from "./workout-summary.js";
import { trackFunnel, trackFunnelOnce } from "./analytics.js";
import {
  notifyRestComplete,
  restAlertCapability,
  restAlertsEnabled,
  enableRestAlerts,
  hapticsCapability,
  scheduleRestPush,
  cancelRestPush,
} from "./workout-alerts.js";
import { createRestAlarm } from "./rest-alarm.js";
import { isCardioEntry } from "./lib/plan.js";

const $ = (id) => document.getElementById(id);
const el = {
  idle: $("workout-idle"),
  routineList: $("routine-list"),
  startEmpty: $("start-empty"),
  backfillDate: $("backfill-date"),
  backfillStart: $("backfill-start"),
  repeatLast: $("repeat-last"),
  backdateNote: $("session-backdate"),
  restOffer: $("rest-offer"),
  restOfferText: $("rest-offer-text"),
  restOfferYes: $("rest-offer-yes"),
  restOfferNo: $("rest-offer-no"),
  session: $("workout-session"),
  name: $("session-name"),
  unitToggle: $("session-unit"),
  timer: $("session-timer"),
  exercises: $("session-exercises"),
  addEx: $("session-add-exercise"),
  finish: $("session-finish"),
  discard: $("session-discard"),
  saveRoutine: $("session-save-routine"),
  diff: $("session-diff"),
  pain: $("session-pain"),
  summaryModal: $("workout-summary"),
  summaryContent: $("summary-content"),
  summaryClose: $("summary-close"),
  history: $("workout-history"),
  // fixed action bar + rest timer + tools
  bar: $("session-bar"),
  restTimer: $("rest-timer"),
  restTime: $("rest-time"),
  restPresets: $("rest-presets"),
  restCustom: $("rest-custom"),
  restFill: $("rest-fill"),
  toolsToggle: $("session-tools-toggle"),
  tools: $("session-tools"),
  plateTarget: $("plate-target"),
  plateBar: $("plate-bar"),
  plateOut: $("plate-out"),
  ormWeight: $("orm-weight"),
  ormReps: $("orm-reps"),
  ormOut: $("orm-out"),
  // picker
  picker: $("exercise-picker"),
  search: $("exercise-search"),
  results: $("exercise-results"),
  pickerClose: $("exercise-picker-close"),
};

const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const DRAFT_KEY = "spotterai.session.draft";

function esc(t) {
  const d = document.createElement("div");
  d.textContent = t == null ? "" : String(t);
  return d.innerHTML.replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
const unit = () => getState().unit || "kg";

function renderUnitBtn() {
  const u = unit();
  el.unitToggle?.querySelectorAll(".session-unit__opt").forEach((b) => b.classList.toggle("is-active", b.dataset.u === u));
}

// Switch the weight unit mid-session: flips the global unit (so it stays the
// single source of truth + converts saved history) AND converts the weights
// already typed into the live, unsaved session, then re-renders.
function switchUnit(next) {
  if ((next !== "kg" && next !== "lb") || next === unit()) return;
  const wf = next === "lb" ? 2.2046226218 : 1 / 2.2046226218;
  if (session) {
    for (const ex of session.exercises) {
      for (const s of ex.sets || []) {
        const w = Number(s.weight);
        if (s.weight !== "" && s.weight != null && Number.isFinite(w) && w > 0) {
          s.weight = String(Math.round(w * wf * 10) / 10);
        }
      }
    }
  }
  setUnit(next); // converts saved bodyweight/sets + flips the global unit
  if (session) {
    session.exercises.forEach((ex) => (ex.prev = lastSetFor(ex.name)));
    renderSession();
    saveDraft();
  }
  renderUnitBtn();
}

/** Put the PR tag on exactly the rows that are one now. Undoing or editing a
 *  set can move the record to a different row, so every row of the block is
 *  reset, not just the one that was tapped. */
function syncPRMarks(block, ei, marks) {
  block.querySelectorAll(".set-row").forEach((row) => {
    const on = marks.has(`${ei}:${row.dataset.set}`);
    row.classList.toggle("is-pr", on);
    const cell = row.querySelector(".set-n");
    const tag = cell?.querySelector(".set-pr");
    if (on && cell && !tag) cell.insertAdjacentHTML("beforeend", '<span class="set-pr">PR</span>');
    else if (!on && tag) tag.remove();
  });
}

/** The moment itself: a short buzz where the device allows one, and a toast.
 *  No confetti, no sound. The row tag is what stays. */
function prMoment(name, weight) {
  try {
    navigator.vibrate?.(60);
  } catch {
    /* ignore */
  }
  toast(`<strong>New PR</strong> · ${esc(name)} ${esc(weight)}${esc(unit())}`);
}

// ----------------------------------------------------------------------------
// Toast (shares #toast-root with the dashboard)
// ----------------------------------------------------------------------------
function toast(html) {
  let root = $("toast-root");
  if (!root) {
    root = document.createElement("div");
    root.id = "toast-root";
    root.className = "toast-root";
    document.body.appendChild(root);
  }
  const t = document.createElement("div");
  t.className = "toast toast--xp";
  t.innerHTML = html;
  root.appendChild(t);
  requestAnimationFrame(() => t.classList.add("show"));
  setTimeout(() => {
    t.classList.remove("show");
    setTimeout(() => t.remove(), 300);
  }, 3000);
}

// ----------------------------------------------------------------------------
// Session state + draft
// ----------------------------------------------------------------------------
let session = null; // { name, startedAt, exercises:[{name,muscle,prev,sets:[{weight,reps,done}]}] }
let timerId = null;

function saveDraft() {
  try {
    if (session) localStorage.setItem(DRAFT_KEY, JSON.stringify(session));
    else localStorage.removeItem(DRAFT_KEY);
  } catch {
    /* ignore */
  }
}
function loadDraft() {
  try {
    return JSON.parse(localStorage.getItem(DRAFT_KEY) || "null");
  } catch {
    return null;
  }
}

function fmtTime(sec) {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}
function tick() {
  if (!session || !el.timer) return;
  el.timer.textContent = fmtTime(Math.max(0, Math.floor((Date.now() - session.startedAt) / 1000)));
}
function startTimer() {
  stopTimer();
  tick();
  timerId = setInterval(tick, 1000);
}
function stopTimer() {
  if (timerId) clearInterval(timerId);
  timerId = null;
}

// ----------------------------------------------------------------------------
// Rest timer (auto-starts when a set is checked done)
// ----------------------------------------------------------------------------
// `restId` only drives the on-screen countdown. The alarm itself lives in
// rest-alarm.js, on a wall-clock deadline with its tone pre-booked on the audio
// timeline, because this interval is exactly what a locked screen freezes.
let restId = null;
let restTotal = 120;
const restAlarm = createRestAlarm({ onFire: () => restDone() });
/** A burst of +15s taps settles into one booking after this long. */
const REBOOK_DEBOUNCE_MS = 600;
let rebookId = null;
const REST_KEY = "spotterai.rest.default";
let restDefault = clampRest(Number(localStorage.getItem(REST_KEY)) || 120);

function clampRest(s) {
  return Math.max(5, Math.min(3600, Math.round(s) || 120));
}
// Parse a custom rest entry: "m:ss" / "mm:ss", or a bare number ("3" → 3 min,
// "150" → 150 s). Returns clamped seconds, or null if it can't be read.
function parseRestInput(str) {
  const t = String(str || "").trim();
  if (!t) return null;
  if (t.includes(":")) {
    const [m, s] = t.split(":");
    const sec = (Number(m) || 0) * 60 + (Number(s) || 0);
    return sec > 0 ? clampRest(sec) : null;
  }
  const n = Number(t);
  if (!isFinite(n) || n <= 0) return null;
  return clampRest(n <= 10 ? n * 60 : n);
}
function setRestDefault(sec) {
  restDefault = clampRest(sec);
  try { localStorage.setItem(REST_KEY, String(restDefault)); } catch { /* private mode / quota: rest default falls back to the built-in */ }
  renderRestIdle();
}
function renderRestPresets() {
  el.restPresets?.querySelectorAll(".rest-preset").forEach((b) => b.classList.toggle("is-active", Number(b.dataset.restSet) === restDefault));
}
// Idle state: show the chosen default + presets, clear the progress bar.
function renderRestIdle() {
  el.restTimer?.classList.remove("is-running");
  if (el.restTime) el.restTime.textContent = fmtTime(restDefault);
  if (el.restFill) el.restFill.style.transform = "scaleX(0)";
  renderRestPresets();
  syncBarGeometry(); // idle swaps +15s/Skip for Start, which can change the wrap
}

// The duration presets are a popover over the action bar, not a permanent row.
// You pick a rest length once and then never touch it again for the rest of the
// session, so it does not earn standing space next to Start / +15s / Finish.
function setRestPicking(open) {
  el.restTimer?.classList.toggle("is-picking", open);
  el.restTimer?.querySelector("[data-rest-open]")?.setAttribute("aria-expanded", String(open));
}

function startRest(sec = restDefault) {
  if (!el.restTimer) return;
  stopRest();
  restTotal = clampRest(sec);
  // Arming happens inside the tap that got us here. That gesture is the only
  // moment the AudioContext can be unlocked, and an alarm that cannot make a
  // sound is the whole bug.
  restAlarm.arm(restTotal);
  // Book the notification for the deadline with the server, when there is one.
  // This is the route that survives a locked screen; the local notification in
  // restDone() cannot, because it needs page JS awake at that moment.
  scheduleRestPush(restAlarm.endsAt()).catch(() => {});
  el.restTimer.classList.add("is-running");
  tickRest();
  restId = setInterval(tickRest, 500);
}
function tickRest() {
  const left = restAlarm.remaining();
  if (el.restTime) el.restTime.textContent = fmtTime(left);
  if (el.restFill) el.restFill.style.transform = `scaleX(${restTotal ? Math.max(0, left / restTotal) : 0})`;
  // While the tab is visible this is what ends the rest, not the setTimeout
  // backstop: the deadline is read from the clock, so it cannot be late.
  if (left <= 0) restAlarm.reconcile();
}
/** Stop the on-screen countdown WITHOUT touching the alarm. Used by restDone,
 *  which must not cancel the tone it is currently playing. */
function stopRestDisplay() {
  if (restId) clearInterval(restId);
  restId = null;
}
function stopRest() {
  stopRestDisplay();
  if (rebookId) { clearTimeout(rebookId); rebookId = null; }
  restAlarm.disarm();
  cancelRestPush().catch(() => {});
}
function skipRest() {
  stopRest();
  renderRestIdle();
}
function addRest(sec) {
  if (!el.restTimer || !el.restTimer.classList.contains("is-running")) return;
  const next = Math.max(1, restAlarm.remaining() + sec);
  restTotal = Math.max(restTotal, next); // keep the bar sane when extending
  restAlarm.arm(next); // re-arm so the tone moves with the deadline
  // The tone moves immediately; the BOOKING waits for the tapping to stop.
  // Tapping +15s four times is one deadline, and should cost one booking
  // rather than four cancel/book round trips against a 20/min budget.
  if (rebookId) clearTimeout(rebookId);
  rebookId = setTimeout(() => {
    rebookId = null;
    if (restAlarm.armed()) scheduleRestPush(restAlarm.endsAt()).catch(() => {});
  }, REBOOK_DEBOUNCE_MS);
  tickRest();
}
function restDone() {
  stopRestDisplay();
  if (rebookId) { clearTimeout(rebookId); rebookId = null; }
  tickRest();
  try {
    navigator.vibrate?.([200, 80, 200]);
  } catch {
    /* ignore */
  }
  // No beep() here any more. The tone was booked on the audio timeline when the
  // rest started, so it plays on time even with the screen off, where a call
  // made at this moment would have been suspended into silence.
  //
  // The local notification ALWAYS fires. It used to be suppressed when a push
  // had been booked and we were running late, on the assumption that the push
  // had already shown the banner. But "booked" only ever meant QStash accepted
  // the message: a phone that was offline past the push TTL, an expired
  // subscription, a rotated key, all leave the user with no notification at
  // all, which is worse than before this feature existed. Both banners share a
  // tag and neither sets renotify, so when the push DID land this replaces it
  // silently rather than alerting twice.
  notifyRestComplete().catch(() => {});
  cancelRestPush().catch(() => {}); // a no-op if it already fired; frees the token either way
  // Let the tone finish before releasing the keepalive.
  setTimeout(() => {
    restAlarm.disarm();
    renderRestIdle();
  }, 1500);
}

// Coming back to a visible tab: fire anything the throttled backstop owed us,
// then resync the display, which has been frozen the whole time.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible" || !restAlarm.armed()) return;
  restAlarm.reconcile();
  tickRest();
});

// ----------------------------------------------------------------------------
// Tools — plate calculator + 1RM estimate
// ----------------------------------------------------------------------------
function renderPlates() {
  if (!el.plateOut) return;
  const u = unit();
  const bar = Number(el.plateBar.value) || (u === "lb" ? 45 : 20);
  const target = Number(el.plateTarget.value) || 0;
  if (target <= 0) return void (el.plateOut.innerHTML = `<span class="muted">Enter a target weight.</span>`);
  if (target < bar) return void (el.plateOut.innerHTML = `<span class="muted">Target is below the bar (${bar}${u}).</span>`);
  let perSide = (target - bar) / 2;
  const plates = u === "lb" ? [45, 35, 25, 10, 5, 2.5] : [25, 20, 15, 10, 5, 2.5, 1.25];
  const used = [];
  for (const p of plates) {
    const c = Math.floor(perSide / p + 1e-9);
    if (c > 0) {
      used.push([p, c]);
      perSide -= p * c;
    }
  }
  const leftover = Math.round(perSide * 100) / 100;
  el.plateOut.innerHTML = used.length
    ? `<p class="plate-line"><span class="muted">Per side:</span> ${used.map(([p, c]) => `<span class="plate-chip">${c}×${p}</span>`).join(" ")}</p>${leftover > 0 ? `<p class="muted">~${leftover}${u} left over (no standard plate).</p>` : ""}`
    : `<span class="muted">Just the bar, no plates needed.</span>`;
}
function renderOrm() {
  if (!el.ormOut) return;
  const w = Number(el.ormWeight.value) || 0;
  const r = Number(el.ormReps.value) || 0;
  if (w <= 0 || r <= 0) return void (el.ormOut.innerHTML = `<span class="muted">Enter weight × reps.</span>`);
  const u = unit();
  const orm = Math.round(epley1RM(w, r));
  const pcts = [95, 90, 85, 80, 75, 70];
  el.ormOut.innerHTML = `<p class="orm-est">Est. 1RM <strong>${orm} ${u}</strong></p>
    <ul class="orm-table">${pcts.map((p) => `<li><span>${p}%</span><span>${Math.round((orm * p) / 100)} ${u}</span></li>`).join("")}</ul>`;
}

// ----------------------------------------------------------------------------
// Lifecycle
// ----------------------------------------------------------------------------
function defaultName() {
  const h = new Date().getHours();
  return h < 12 ? "Morning Workout" : h < 17 ? "Afternoon Workout" : "Evening Workout";
}

// A live session takes over the screen. Measured on a 375px viewport with three
// exercises logged, the dashboard put 43 of its 79 controls OUTSIDE the session
// (page header, first-run welcome, the Train/Stats/History tabs, Quick log) and
// pushed the first weight input 1185px down — a screen and a half below the
// fold, on the one page you use with a barbell waiting. `session-live` collapses
// all of that (style.css owns the rules); this function owns the class.
function setSessionChrome(live) {
  document.body.classList.toggle("session-live", live);
  if (live) syncBarGeometry();
  else setRestPicking(false);
}

// Publish the bar's REAL height so the things stacking on top of it (the coach
// FAB, the page's bottom clearance) read a measurement rather than a guess.
//
// The bar is one 66px row in every state I measured, and style.css defaults to
// that so the layout is correct with this function never running. But the row is
// allowed to wrap rather than overflow, and it does wrap at 320px once Finish
// becomes "Save changes" (editing a logged workout) alongside +15s and Skip. A
// hard-coded height would drop the FAB straight back on top of Finish in exactly
// that case, which is the bug this whole bar exists to fix.
//
// Deliberately NOT publishing a left offset: the shell is a 96px icon rail at
// every width above 961px and a full-width top bar below it, so CSS already
// knows where the content column starts.
function syncBarGeometry() {
  const h = el.bar?.offsetHeight;
  if (h) document.body.style.setProperty("--session-bar-h", `${h}px`);
}

function startSession(preset) {
  session = preset || { name: defaultName(), startedAt: Date.now(), exercises: [], source: "dashboard" };
  if (!session.startedAt) session.startedAt = Date.now();
  session.source = session.source || "dashboard";
  if (!session.editingId && !session.funnelStarted) {
    // Activation only. trackFunnelOnce persists a per-profile marker, so this
    // fires for a person's genuine first session and never again — previously
    // it re-fired once per browser session forever, including for the owner.
    trackFunnelOnce("first_workout_started", { source: session.source });
    session.funnelStarted = true;
  }
  // Re-attach "previous" references (not stored in routines/plans).
  session.exercises.forEach((ex) => (ex.prev = ex.prev || lastSetFor(ex.name)));
  // The session renders inside the Train panel. Started from Today or Split Lab
  // while the Stats or History tab was selected, that panel is hidden and the
  // session is invisible — so bring Train forward before revealing it.
  document.getElementById("dash-tab-train")?.click();
  el.idle.hidden = true;
  el.session.hidden = false;
  el.name.value = session.name;
  renderBackdateNote();
  renderRestOffer();
  // Set the Finish label BEFORE revealing the bar: "Save changes" is wider than
  // "Finish" and is what makes the bar wrap on a narrow screen, so measuring
  // first would measure the wrong bar.
  if (el.finish) el.finish.textContent = session.editingId ? "Save changes" : "Finish";
  setSessionChrome(true);
  renderUnitBtn();
  // Reflect any saved difficulty rating on the chips.
  el.diff?.querySelectorAll(".session-diff__chip").forEach((c) => c.classList.toggle("is-active", session.difficulty === c.dataset.diff));
  renderSession();
  startTimer();
  // With the dashboard chrome collapsed the session starts at the top of the
  // page, so land there rather than wherever the previous view was scrolled to.
  window.scrollTo(0, 0);
  saveDraft();
}

function showIdle() {
  stopTimer();
  skipRest();
  el.session.hidden = true;
  el.idle.hidden = false;
  setSessionChrome(false);
  renderIdle();
}

function discardSession() {
  const hasWork = session?.exercises?.some((ex) => ex.sets.some(setHasWork));
  if (hasWork && !confirm("Discard this workout? Logged sets will be lost.")) return;
  session = null;
  saveDraft();
  showIdle();
}



function finishSession() {
  if (!session) return;
  const exercises = session.exercises
    .map((ex) => ({ name: ex.name, muscle: ex.muscle, sets: ex.sets.filter(setHasWork) }))
    .filter((ex) => ex.sets.length);
  if (!exercises.length) {
    toast("<strong>Log a set first</strong>: fill in at least one set.");
    return;
  }
  // Editing an already-logged workout → update it in place (keeps its date +
  // original duration, recomputes volume/XP). No summary — nothing new happened.
  if (session.editingId) {
    const w = updateWorkout(session.editingId, { name: el.name.value.trim() || session.name, exercises, difficulty: session.difficulty });
    session = null;
    saveDraft();
    showIdle();
    toast(w ? `<strong>Workout updated</strong> · ${esc(w.name)}` : "Couldn't update that workout.");
    return;
  }
  const durationSec = Math.floor((Date.now() - session.startedAt) / 1000);
  const source = session.source || "unknown";
  const priorPRs = deriveStats().prs || {}; // capture BEFORE the workout is added
  // `logDate` is only set when the user deliberately backdated this session.
  // Undefined falls through to addWorkout's own today() default.
  const { workout, newAchievements } = addWorkout({
    name: el.name.value.trim() || session.name,
    exercises,
    durationSec,
    difficulty: session.difficulty,
    ...(session.logDate ? { date: session.logDate } : {}),
  });
  if (workout) {
    // Two different questions, two different events. `workout_completed` is
    // ongoing volume and fires every time. `first_workout_completed` is the
    // activation metric and fires once per profile, ever — it used to fire on
    // every addWorkout, so the owner's own training kept it lit in every
    // window and it could never show whether a stranger got going.
    trackFunnel("workout_completed", { source });
    trackFunnelOnce("first_workout_completed", { source });
  }
  for (const a of newAchievements) toast(`Achievement · <strong>${esc(a.name)}</strong> · +${a.xp} XP`);
  session = null;
  saveDraft();
  showIdle();

  // Completion summary (PRs, difficulty, next action, recovery nudge).
  const todayStr = new Date().toISOString().slice(0, 10);
  const painToday = getPainReports().filter((r) => r.date === todayStr);
  showSummary(buildWorkoutSummary({ workout, priorPRs, painToday }));
}

// ----------------------------------------------------------------------------
// Completion summary modal
// ----------------------------------------------------------------------------
function showSummary(s) {
  if (!el.summaryModal || !el.summaryContent) return;
  const stat = (v, label) => `<div class="summary-stat"><span class="summary-stat__v">${esc(v)}</span><span class="summary-stat__l">${esc(label)}</span></div>`;
  const u = getState().unit;
  el.summaryContent.innerHTML = `
    <p class="summary-name">${esc(s.name)} · ${fmtTime(s.durationSec)}</p>
    <div class="summary-stats">
      ${stat(s.exerciseCount, "exercises")}
      ${stat(s.setCount, "sets")}
      ${stat(`${(s.volume / 1000).toFixed(1)}k`, `${u} moved`)}
      ${stat(`+${s.xp}`, "XP")}
    </div>
    ${s.prs.length ? `<div class="summary-prs"><span class="summary-prs__badge">New PR${s.prs.length > 1 ? "s" : ""}</span> ${s.prs.map((p) => `${esc(p.name)} ${esc(p.weight)}${esc(u)}`).join(" · ")}</div>` : ""}
    ${s.difficultyLabel ? `<p class="summary-row"><span class="summary-k">Felt</span> ${esc(s.difficultyLabel)}</p>` : ""}
    <p class="summary-row"><span class="summary-k">Next time</span> ${esc(s.nextAction)}</p>
    ${s.painFlag ? `<p class="summary-pain">You reported pain today, so SpotterAI logged it as a limitation. Don't train through pain.</p>` : ""}
    <p class="summary-nudge">${esc(s.recoveryNudge)}</p>
    <div class="summary-actions">
      <button type="button" class="btn btn--primary btn--sm" data-summary="done">Done</button>
      <button type="button" class="btn btn--ghost btn--sm" data-summary="progress">View progress</button>
    </div>`;
  el.summaryModal.classList.add("is-open");
  el.summaryModal.setAttribute("aria-hidden", "false");
}
function closeSummary() {
  el.summaryModal?.classList.remove("is-open");
  el.summaryModal?.setAttribute("aria-hidden", "true");
}

// ----------------------------------------------------------------------------
// Exercises within a session
// ----------------------------------------------------------------------------
// Custom exercises + anything you've logged, merged into the picker search so
// any movement stays findable (and gets remembered).
function exerciseExtras() {
  const out = [];
  const seen = new Set();
  for (const e of [...getCustomExercises(), ...getLoggedExerciseNames()]) {
    const k = e.name.toLowerCase();
    if (seen.has(k) || findExercise(e.name)) continue;
    seen.add(k);
    out.push({ name: e.name, muscle: e.muscle || "", cardio: e.cardio === true });
  }
  return out;
}

// `cardioOverride` (true/false) wins when known (library lookup or AI). Otherwise
// we fall back to the built-in cardio check.
function addExercise(name, muscle, cardioOverride) {
  const cardio = typeof cardioOverride === "boolean" ? cardioOverride : isCardio(name);
  const timed = !cardio && isTimeBased(name);
  // Persist anything not in the built-in library so it's searchable next time.
  if (!findExercise(name)) addCustomExercise({ name, muscle, cardio });
  const prev = lastSetFor(name);
  // Auto-progression: a suggested target load for this session (shown as a hint
  // + the weight placeholder), computed from the last top set.
  const suggest = cardio ? null : suggestProgression(name);
  session.exercises.push({
    name,
    muscle: muscle || findExercise(name)?.muscle || "",
    cardio,
    prev,
    suggest,
    timed,
    // Three logging shapes, not two. Cardio is minutes + distance; an isometric
    // hold or loaded carry is weight + SECONDS; everything else is weight x reps.
    // Without the third, a plank and a farmer's carry asked for reps in kg.
    sets: [
      cardio
        ? { durationMin: "", distance: "", done: false }
        : timed
          ? { weight: "", durationSec: "", done: false }
          : { weight: "", reps: "", done: false },
    ],
  });
  renderSession();
  saveDraft();
}

// After a custom exercise is added, ask the AI to tag its muscle group + whether
// it's cardio, then patch the stored entry and the live session. Runs in the
// background so the add itself is instant and never blocks on the network.
async function enrichExercise(name) {
  let info;
  try {
    info = await classifyExercise(name);
  } catch {
    return; // AI unavailable, it stays a plain custom entry
  }
  if (!info) return;
  updateCustomExercise(name, info.muscle, info.cardio);

  let changed = false;
  for (const ex of session?.exercises || []) {
    if (ex.name.toLowerCase() !== name.toLowerCase()) continue;
    if (info.muscle && !ex.muscle) {
      ex.muscle = info.muscle;
      changed = true;
    }
    // Switch to cardio (time/distance) only if nothing's been logged yet, so we
    // never wipe sets the user already typed.
    if (info.cardio && !ex.cardio && ex.sets.every((s) => !setHasWork(s))) {
      ex.cardio = true;
      ex.sets = [{ durationMin: "", distance: "", done: false }];
      changed = true;
    }
  }
  if (changed) {
    renderSession();
    saveDraft();
  }
}

function renderSession() {
  if (!session) return;
  const u = unit();
  const prMarks = livePRs(session.exercises, deriveStats().prs || {});
  el.exercises.innerHTML = session.exercises
    .map((ex, ei) => {
      const cardio = ex.cardio || isCardio(ex.name);
      const timed = !cardio && (ex.timed ?? isTimeBased(ex.name));
      const prevText = ex.prev ? `Previous: ${ex.prev.top.weight ? ex.prev.top.weight + u + " × " : ""}${ex.prev.top.reps || ex.prev.sets.length + " sets"}` : "No history yet";
      const sug = !cardio && ex.suggest && ex.suggest.weight ? ex.suggest : null;
      const targetTag = sug ? `<span class="ex-target" title="Auto-progression from your last session">▲ Target ${sug.weight}${u}${sug.increment > 0 ? ` (+${sug.increment})` : ""}</span>` : "";
      const head = cardio
        ? "<th>Min</th><th>Dist</th>"
        : timed
          ? `<th>${u}</th><th>Sec</th>`
          : `<th>${u}</th><th>Reps</th>`;
      const rows = ex.sets
        .map((s, si) => {
          const prevSet = ex.prev?.sets?.[si];
          const prevCell = prevSet ? `${prevSet.weight ? prevSet.weight + "×" : ""}${prevSet.reps || "–"}` : "–";
          const cells = cardio
            ? `<td><input class="input set-in" data-f="durationMin" type="number" inputmode="decimal" value="${esc(s.durationMin ?? "")}" placeholder="min" aria-label="Set ${si + 1} duration in minutes" /></td>
               <td><input class="input set-in" data-f="distance" type="number" inputmode="decimal" value="${esc(s.distance ?? "")}" placeholder="${unit() === "lb" ? "mi" : "km"}" aria-label="Set ${si + 1} distance" /></td>`
            : timed
            ? `<td><input class="input set-in" data-f="weight" type="number" inputmode="decimal" value="${esc(s.weight ?? "")}" placeholder="${esc(prevSet?.weight ?? "")}" aria-label="Set ${si + 1} added weight in ${u}, leave blank for bodyweight" /></td>
               <td><input class="input set-in" data-f="durationSec" type="number" inputmode="numeric" value="${esc(s.durationSec ?? "")}" placeholder="${esc(prevSet?.durationSec ?? "30")}" aria-label="Set ${si + 1} hold in seconds" /></td>`
            : `<td><input class="input set-in" data-f="weight" type="number" inputmode="decimal" value="${esc(s.weight ?? "")}" placeholder="${esc(sug?.weight ?? prevSet?.weight ?? "")}" aria-label="Set ${si + 1} weight in ${u}" />
                <div class="set-step"><button type="button" class="set-step__btn" data-act="step-weight" data-dir="-1" aria-label="Set ${si + 1} weight down">-</button><button type="button" class="set-step__btn" data-act="step-weight" data-dir="1" aria-label="Set ${si + 1} weight up">+</button></div></td>
               <td><input class="input set-in" data-f="reps" type="number" inputmode="numeric" value="${esc(s.reps ?? "")}" placeholder="${esc(prevSet?.reps ?? "")}" aria-label="Set ${si + 1} reps" /></td>`;
          const isPR = prMarks.has(`${ei}:${si}`);
          return `<tr class="set-row ${s.done ? "is-done" : ""}${isPR ? " is-pr" : ""}" data-set="${si}">
            <td class="set-n">${si + 1}${isPR ? '<span class="set-pr">PR</span>' : ""}</td>
            <td class="set-prev">${cardio ? "–" : prevCell}</td>
            ${cells}
            <td class="set-ctl">
              <button type="button" class="set-done" data-act="toggle-done" aria-label="Mark set done">✓</button>
              <button type="button" class="set-del" data-act="del-set" aria-label="Remove set">×</button>
            </td>
          </tr>`;
        })
        .join("");
      return `<div class="ex-block" data-ex="${ei}">
        <div class="ex-block__head">
          <div class="ex-block__title"><span class="ex-block__name">${esc(ex.name)}</span><span class="ex-block__prev">${esc(prevText)}${targetTag}</span></div>
          <button type="button" class="ex-block__del" data-act="del-ex" aria-label="Remove exercise">×</button>
        </div>
        <table class="set-table">
          <thead><tr><th>Set</th><th>Prev</th>${head}<th></th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
        <button type="button" class="add-set" data-act="add-set">+ Add set</button>
      </div>`;
    })
    .join("");
}

// ----------------------------------------------------------------------------
// Idle view (start options + routines + plan)
// ----------------------------------------------------------------------------
/** Banner shown only while a session is deliberately backdated, so a past-dated
 *  save can never be a silent surprise at Finish. */
const REST_OFFER_DISMISSED = "spotterai.restAlerts.offerDismissed";

/**
 * Offer the rest alert where the rest actually happens.
 *
 * The alert has always existed and always defaulted off, and its only switch
 * lived in Account, which nobody opens between sets. So the feature shipped and
 * effectively nobody had it on. This asks once, at the moment it is obviously
 * useful, and never asks again.
 *
 * Shown only when it can actually be acted on: hidden when alerts are already
 * on, when permission was refused, and when the browser will never do it.
 * On iOS in a Safari tab it explains the one thing that WOULD make it work.
 */
function renderRestOffer() {
  if (!el.restOffer) return;
  let dismissed = false;
  try {
    dismissed = localStorage.getItem(REST_OFFER_DISMISSED) === "true";
  } catch {
    /* storage disabled; treat as not dismissed */
  }
  const cap = restAlertCapability();
  const offerable = cap === "needs-permission" || cap === "needs-install";
  const show = !dismissed && !restAlertsEnabled() && offerable && restOfferEligible(getState().workouts?.length);
  const was = el.restOffer.hidden;
  el.restOffer.hidden = !show;
  // Showing this makes the fixed session bar taller, and the chat FAB is
  // positioned off --session-bar-h. Without a re-measure the FAB sits on top of
  // the offer's buttons at phone width, which is the collision this bar's
  // geometry sync exists to prevent.
  if (was !== el.restOffer.hidden) requestAnimationFrame(syncBarGeometry);
  if (!show) return;

  if (el.restOfferText) {
    el.restOfferText.textContent =
      cap === "needs-install"
        ? "Add SpotterAI to your home screen to get a rest notification. iOS only gives them to installed apps."
        : hapticsCapability() === "vibration"
          ? "Get a notification and a buzz when rest ends?"
          : "Get a notification when rest ends? On iPhone it is also the only way to get a buzz.";
  }
  // Nothing to grant on iOS-in-Safari; the fix is an install, not a prompt.
  if (el.restOfferYes) el.restOfferYes.hidden = cap === "needs-install";
}

function dismissRestOffer() {
  try {
    localStorage.setItem(REST_OFFER_DISMISSED, "true");
  } catch {
    /* storage disabled; it reappears next session, which is acceptable */
  }
  renderRestOffer();
}

function renderBackdateNote() {
  if (!el.backdateNote) return;
  const date = session?.logDate;
  el.backdateNote.hidden = !date;
  if (!date) return;
  const label = new Date(date + "T12:00:00").toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
  el.backdateNote.innerHTML = `Logging this session for <strong>${esc(label)}</strong>. <button type="button" class="btn-link" data-act="clear-backdate">Log for today instead</button>`;
}

/** Open an empty session dated `date`. Refuses anything outside the window. */
function startBackfillSession(date) {
  if (!isBackfillDate(date)) {
    toast("<strong>Pick a date</strong> within the last " + BACKFILL_MAX_DAYS + " days.");
    return;
  }
  if (session) {
    // Never clobber typed sets; retarget the session in progress instead.
    session.logDate = date;
    saveDraft();
    renderBackdateNote();
    return;
  }
  startSession({ name: defaultName(), startedAt: Date.now(), exercises: [], source: "backfill", logDate: date });
}

function renderBackfillControls() {
  if (el.backfillDate) {
    el.backfillDate.max = dateDaysAgo(0);
    el.backfillDate.min = dateDaysAgo(BACKFILL_MAX_DAYS);
    if (!el.backfillDate.value) el.backfillDate.value = dateDaysAgo(1);
  }
  // "Repeat last session" is only truthful when there IS a last session.
  if (el.repeatLast) el.repeatLast.hidden = !getState().workouts?.length;
}

function renderIdle() {
  if (!el.routineList) return;
  const routines = getRoutines();
  const planDays = store.plan?.days || [];
  let html = "";

  if (routines.length) {
    html += `<p class="workout-grouplabel">Saved workouts · tap to load every exercise</p>`;
    html += `<div class="saved-grid">${routines
      .map(
        (r) => `<div class="saved-w" data-id="${r.id}">
          <button type="button" class="saved-w__load" data-act="start-routine">
            <span class="saved-w__name">${esc(r.name)}</span>
            <span class="saved-w__meta">${r.exercises.length} exercise${r.exercises.length === 1 ? "" : "s"} · load &amp; start</span>
          </button>
          <button type="button" class="routine__del" data-act="del-routine" aria-label="Delete saved workout">×</button>
        </div>`
      )
      .join("")}</div>`;
  } else {
    html += `<p class="workout-hint">Build a workout below, then tap <strong>“Save this workout”</strong> and it'll appear here to load in one tap next time. No scrolling to re-add exercises at the gym.</p>`;
  }
  if (planDays.length) {
    html += `<p class="workout-grouplabel">From your plan · tap to load</p>`;
    html += `<div class="saved-grid">${planDays
      .map((d, i) => `<button type="button" class="saved-w__load saved-w__load--plan" data-act="start-plan" data-i="${i}"><span class="saved-w__name">${esc(d.focus || d.day || "Session")}</span><span class="saved-w__meta">${(d.exercises || []).length} exercise${(d.exercises || []).length === 1 ? "" : "s"} · load &amp; start</span></button>`)
      .join("")}</div>`;
  }
  el.routineList.innerHTML = html;
  renderBackfillControls();
}

function sessionFromRoutine(r) {
  return {
    name: r.name,
    startedAt: Date.now(),
    exercises: (r.exercises || []).map((e) => ({
      name: e.name,
      muscle: e.muscle || findExercise(e.name)?.muscle || "",
      cardio: isCardio(e.name),
      sets: (e.sets?.length ? e.sets : [{}]).map((s) => ({ weight: s.weight || "", reps: s.reps || "", done: false })),
    })),
  };
}
// Reopen a LOGGED workout for editing: sets come back pre-filled and marked
// done; `editingId` makes finishSession update in place instead of adding.
function sessionFromWorkout(w) {
  return {
    name: w.name,
    startedAt: Date.now(),
    editingId: w.id,
    difficulty: w.difficulty || null,
    exercises: (w.exercises || []).map((e) => ({
      name: e.name,
      muscle: e.muscle || findExercise(e.name)?.muscle || "",
      cardio: isCardio(e.name),
      sets: (e.sets?.length ? e.sets : [{}]).map((s) => ({
        weight: s.weight || "",
        reps: s.reps || "",
        ...(s.durationMin ? { durationMin: s.durationMin } : {}),
        ...(s.distance ? { distance: s.distance } : {}),
        done: true,
      })),
    })),
  };
}

function sessionFromPlanDay(day, source = "dashboard") {
  return {
    name: day.focus || "Session",
    startedAt: Date.now(),
    source,
    exercises: (day.exercises || []).map((e) => {
      const repsNum = parseInt(String(e.reps).match(/\d+/)?.[0] || "", 10);
      const count = Math.max(1, Number(e.sets) || 1);
      // The plan states `type` for cardio now, so trust it over the name: a
      // prescribed run should open with the minutes/distance inputs, not with
      // weight x reps waiting to be filled in with nothing.
      const cardio = isCardioEntry(e);
      return {
        name: e.name,
        muscle: findExercise(e.name)?.muscle || "",
        cardio,
        // Pre-fill the prescribed duration; it is the number the plan actually
        // asked for, and typing it again is the kind of friction that stops
        // people logging at all.
        sets: Array.from({ length: count }, () =>
          cardio
            ? { weight: "", reps: "", durationMin: Number(e.durationMin) || "", distance: "", done: false }
            : { weight: "", reps: Number.isFinite(repsNum) ? repsNum : "", done: false }
        ),
      };
    }),
  };
}

// ----------------------------------------------------------------------------
// History
// ----------------------------------------------------------------------------
let historyExpanded = false;
const HISTORY_COLLAPSED = 6;
const HISTORY_MAX = 20;
function renderHistory() {
  if (!el.history) return;
  const all = [...getState().workouts].reverse().slice(0, HISTORY_MAX);
  const workouts = historyExpanded ? all : all.slice(0, HISTORY_COLLAPSED);
  const hiddenCount = all.length - workouts.length;
  const u = unit();
  el.history.innerHTML = workouts.length
    ? workouts
        .map((w) => {
          const setCount = (w.exercises || []).reduce((n, e) => n + setsOf(e).length, 0);
          const dur = w.durationSec ? ` · ${fmtTime(w.durationSec)}` : "";
          const detail = (w.exercises || [])
            .map((e) => {
              const sets = setsOf(e)
                .map((s) => (s.durationMin ? `${s.durationMin}min` : `${s.weight ? s.weight + u + "×" : ""}${s.reps}`))
                .join(", ");
              return `<div class="hist__ex"><strong>${esc(e.name)}</strong><span class="muted">${esc(sets)}</span></div>`;
            })
            .join("");
          return `<li class="hist" data-id="${w.id}">
            <button type="button" class="hist__head" data-act="toggle-hist">
              <span class="hist__main"><span class="hist__name">${esc(w.name)}</span><span class="hist__sub">${esc(w.date)}${dur} · ${setCount} ${setCount === 1 ? "set" : "sets"}</span></span>
              <span class="hist__vol">${w.volume ? (w.volume / 1000).toFixed(1) + "k" : "-"}</span>
            </button>
            <div class="hist__detail" hidden>${detail}
              <div class="hist__acts">
                <button type="button" class="btn-link" data-act="edit-workout">Edit workout</button>
                <button type="button" class="btn-link-danger" data-act="del-workout">Delete workout</button>
              </div>
            </div>
          </li>`;
        })
        .join("")
    : `<li class="workout-empty muted">No workouts yet. Start one above.</li>`;
  // Collapsed by default; one toggle reveals the rest. Info intact, wall gone.
  if (hiddenCount > 0 || historyExpanded) {
    el.history.insertAdjacentHTML(
      "beforeend",
      `<li class="hist-more"><button type="button" class="btn-link" data-act="toggle-history">${
        historyExpanded ? "Show recent only" : `Show ${hiddenCount} more workout${hiddenCount === 1 ? "" : "s"}`
      }</button></li>`
    );
  }
}

// ----------------------------------------------------------------------------
// Exercise picker
// ----------------------------------------------------------------------------
function openPicker() {
  el.picker.classList.add("is-open");
  el.picker.setAttribute("aria-hidden", "false");
  el.search.value = "";
  renderResults("");
  setTimeout(() => el.search.focus(), reducedMotion ? 0 : 60);
}
function closePicker() {
  el.picker.classList.remove("is-open");
  el.picker.setAttribute("aria-hidden", "true");
}
function renderResults(q) {
  const list = searchExercises(q, 40, exerciseExtras());
  let html = list
    .map((e) => {
      const cardioAttr = e.cardio === true ? "1" : e.cardio === false ? "0" : "";
      return `<li><button type="button" class="exercise-opt" data-name="${esc(e.name)}" data-muscle="${esc(e.muscle)}" data-cardio="${cardioAttr}"><span>${esc(e.name)}</span><span class="exercise-opt__muscle">${esc(e.muscle)}</span></button></li>`;
    })
    .join("");
  const trimmed = q.trim();
  if (trimmed && !list.some((e) => e.name.toLowerCase() === trimmed.toLowerCase())) {
    html += `<li><button type="button" class="exercise-opt exercise-opt--custom" data-name="${esc(trimmed)}" data-muscle=""><span>Add "${esc(trimmed)}"</span><span class="exercise-opt__muscle">custom · AI tags it</span></button></li>`;
  }
  el.results.innerHTML = html || `<li class="muted exercise-empty">No matches.</li>`;
}

// ----------------------------------------------------------------------------
// Wiring
// ----------------------------------------------------------------------------
function init() {
  // Idle: start buttons
  el.startEmpty?.addEventListener("click", () => startSession());

  // --- Backfill -------------------------------------------------------------
  el.backfillStart?.addEventListener("click", () => startBackfillSession(el.backfillDate?.value));
  el.repeatLast?.addEventListener("click", () => {
    const date = el.backfillDate?.value || dateDaysAgo(1);
    const done = repeatLastWorkout({ date });
    if (!done) return toast("<strong>Nothing to repeat yet</strong>: log a session first.");
    toast(`<strong>Logged</strong> ${esc(done.workout.name)} for ${esc(date)} · +${done.workout.xp} XP`);
    renderIdle();
    renderHistory();
  });
  el.restOfferYes?.addEventListener("click", async () => {
    // Must run from this tap: requestPermission is gesture-gated.
    const result = await enableRestAlerts();
    if (result.enabled) toast("<strong>Rest alerts on</strong> for this device.");
    else if (result.state === "denied") toast("Notifications are blocked in your device settings.");
    dismissRestOffer();
  });
  el.restOfferNo?.addEventListener("click", dismissRestOffer);

  el.backdateNote?.addEventListener("click", (e) => {
    if (!e.target.closest('[data-act="clear-backdate"]') || !session) return;
    delete session.logDate;
    saveDraft();
    renderBackdateNote();
  });
  // Sent by the Today catch-up card. It proposes the date; it never writes.
  window.addEventListener("spotter:log-for-date", (e) => {
    const date = e.detail?.date;
    if (!isBackfillDate(date)) return;
    if (el.backfillDate) el.backfillDate.value = date;
    startBackfillSession(date);
  });
  el.routineList?.addEventListener("click", (e) => {
    const start = e.target.closest('[data-act="start-routine"]');
    const del = e.target.closest('[data-act="del-routine"]');
    const plan = e.target.closest('[data-act="start-plan"]');
    if (start) {
      const r = getRoutines().find((x) => x.id === start.closest(".saved-w").dataset.id);
      if (r) startSession(sessionFromRoutine(r));
    } else if (del) {
      removeRoutine(del.closest(".saved-w").dataset.id);
    } else if (plan) {
      const day = store.plan?.days?.[Number(plan.dataset.i)];
      if (day) startSession(sessionFromPlanDay(day));
    }
  });

  // Session: name + finish/discard + add exercise + save routine
  el.name?.addEventListener("input", () => {
    if (session) {
      session.name = el.name.value;
      saveDraft();
    }
  });
  el.finish?.addEventListener("click", finishSession);
  el.discard?.addEventListener("click", discardSession);
  el.addEx?.addEventListener("click", openPicker);

  // Difficulty feedback ("too easy / just right / too hard")
  el.diff?.addEventListener("click", (e) => {
    const chip = e.target.closest("[data-diff]");
    if (!chip || !session) return;
    session.difficulty = session.difficulty === chip.dataset.diff ? null : chip.dataset.diff;
    el.diff.querySelectorAll(".session-diff__chip").forEach((c) => c.classList.toggle("is-active", c === chip && session.difficulty));
    saveDraft();
  });

  // Mid-session kg/lb toggle
  el.unitToggle?.addEventListener("click", (e) => {
    const opt = e.target.closest("[data-u]");
    if (opt) switchUnit(opt.dataset.u);
  });

  // Report pain mid-workout → Pain Mode
  el.pain?.addEventListener("click", () => window.dispatchEvent(new CustomEvent("spotter:report-pain")));

  // Completion summary actions
  el.summaryClose?.addEventListener("click", closeSummary);
  el.summaryModal?.addEventListener("click", (e) => {
    if (e.target === el.summaryModal) return closeSummary();
    const a = e.target.closest("[data-summary]")?.dataset.summary;
    if (a === "done") closeSummary();
    else if (a === "progress") { closeSummary(); location.hash = "#/progress"; }
  });

  // Rest timer controls: duration presets + start / +15s / skip
  el.restTimer?.addEventListener("click", (e) => {
    if (e.target.closest("[data-rest-open]")) {
      setRestPicking(!el.restTimer.classList.contains("is-picking"));
      return;
    }
    const preset = e.target.closest("[data-rest-set]");
    if (preset) {
      const sec = Number(preset.dataset.restSet);
      const wasRunning = el.restTimer.classList.contains("is-running");
      setRestDefault(sec);
      setRestPicking(false);
      if (wasRunning) startRest(sec); // retarget a running timer
      return;
    }
    const a = e.target.closest("[data-rest]")?.dataset.rest;
    if (a === "start") startRest();
    else if (a === "add") addRest(15);
    else if (a === "skip") skipRest();
  });
  // Custom rest time: set on change/blur, set + start on Enter.
  el.restCustom?.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    const sec = parseRestInput(el.restCustom.value);
    if (sec) { setRestDefault(sec); el.restCustom.value = ""; setRestPicking(false); startRest(sec); }
  });
  el.restCustom?.addEventListener("change", () => {
    const sec = parseRestInput(el.restCustom.value);
    if (sec) { setRestDefault(sec); el.restCustom.value = ""; }
  });
  renderRestIdle();
  // The sidebar collapses 244px -> 96px rail -> mobile top bar as the window
  // narrows, which moves the content column the bar lines up with, and the bar
  // itself can wrap to two rows at 320px. Both are driven by viewport width, so
  // a plain resize listener catches every case a ResizeObserver would here.
  window.addEventListener("resize", syncBarGeometry);
  window.addEventListener("orientationchange", syncBarGeometry);

  // Tools: plate calculator + 1RM estimate
  el.toolsToggle?.addEventListener("click", () => {
    const show = el.tools.hidden;
    el.tools.hidden = !show;
    if (show) {
      if (!el.plateBar.value) el.plateBar.value = unit() === "lb" ? 45 : 20;
      renderPlates();
      renderOrm();
    }
  });
  el.plateTarget?.addEventListener("input", renderPlates);
  el.plateBar?.addEventListener("input", renderPlates);
  el.ormWeight?.addEventListener("input", renderOrm);
  el.ormReps?.addEventListener("input", renderOrm);
  el.saveRoutine?.addEventListener("click", () => {
    if (!session?.exercises.length) return;
    const name = prompt("Name this workout (saved to load in one tap next time):", session.name);
    if (name == null) return;
    addRoutine({ name: name || session.name, exercises: session.exercises });
    toast(`<strong>Workout saved</strong> · ${esc(name || session.name)}. Load it any time from “Start a workout”.`);
  });

  // Session exercise interactions (delegated)
  el.exercises?.addEventListener("input", (e) => {
    const input = e.target.closest(".set-in");
    if (!input || !session) return;
    const ei = Number(input.closest(".ex-block").dataset.ex);
    const si = Number(input.closest(".set-row").dataset.set);
    session.exercises[ei].sets[si][input.dataset.f] = input.value;
    saveDraft();
  });
  el.exercises?.addEventListener("click", (e) => {
    if (!session) return;
    const block = e.target.closest(".ex-block");
    if (!block) return;
    const ei = Number(block.dataset.ex);
    const ex = session.exercises[ei];
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (act === "del-ex") {
      session.exercises.splice(ei, 1);
      renderSession();
      saveDraft();
    } else if (act === "add-set") {
      const last = ex.sets[ex.sets.length - 1] || {};
      // A new set copies the SHAPE of the exercise. Assuming weight x reps here
      // gave a plank a reps field the moment you added a second set.
      const nextSet = ex.cardio
        ? { durationMin: "", distance: "", done: false }
        : (ex.timed ?? isTimeBased(ex.name))
          ? { weight: last.weight || "", durationSec: last.durationSec || "", done: false }
          : { weight: last.weight || "", reps: last.reps || "", done: false };
      ex.sets.push(nextSet);
      renderSession();
      saveDraft();
    } else if (act === "del-set") {
      const si = Number(e.target.closest(".set-row").dataset.set);
      ex.sets.splice(si, 1);
      if (!ex.sets.length) ex.sets.push(ex.cardio ? { durationMin: "", distance: "", done: false } : { weight: "", reps: "", done: false });
      renderSession();
      saveDraft();
    } else if (act === "toggle-done") {
      const rowEl = e.target.closest(".set-row");
      const si = Number(rowEl.dataset.set);
      const priorBest = deriveStats().prs || {};
      const prBefore = livePRs(session.exercises, priorBest);
      ex.sets[si].done = !ex.sets[si].done;
      rowEl.classList.toggle("is-done", ex.sets[si].done);
      if (ex.sets[si].done) {
        // A grey placeholder is not a value. Save what the row shows, so one
        // tap logs the set. Typed values are never replaced.
        const sug = !ex.cardio && ex.suggest && ex.suggest.weight ? ex.suggest : null;
        const { set, filled } = fillSetFromHints(ex.sets[si], hintsFor({ suggest: sug, prevSet: ex.prev?.sets?.[si] }));
        for (const f of filled) {
          ex.sets[si][f] = set[f];
          const box = rowEl.querySelector(`[data-f="${f}"]`);
          if (box) box.value = set[f];
        }
        startRest(); // auto rest between sets
      }
      const prAfter = livePRs(session.exercises, priorBest);
      syncPRMarks(block, ei, prAfter);
      if (prAfter.has(`${ei}:${si}`) && !prBefore.has(`${ei}:${si}`)) prMoment(ex.name, ex.sets[si].weight);
      saveDraft();
    } else if (act === "step-weight") {
      const btn = e.target.closest("[data-act]");
      const rowEl = btn.closest(".set-row");
      const si = Number(rowEl.dataset.set);
      const box = rowEl.querySelector('[data-f="weight"]');
      const next = stepWeight(box.value, box.placeholder, Number(btn.dataset.dir), unit());
      box.value = next;
      ex.sets[si].weight = next;
      saveDraft();
    }
  });

  // Picker
  el.pickerClose?.addEventListener("click", closePicker);
  el.picker?.addEventListener("click", (e) => {
    if (e.target === el.picker) closePicker();
  });
  el.search?.addEventListener("input", () => renderResults(el.search.value));
  el.results?.addEventListener("click", (e) => {
    const opt = e.target.closest(".exercise-opt");
    if (!opt || !session) return;
    const name = opt.dataset.name;
    const cardioAttr = opt.dataset.cardio;
    const cardio = cardioAttr === "1" ? true : cardioAttr === "0" ? false : undefined;
    const isNewCustom = opt.classList.contains("exercise-opt--custom") && !findExercise(name);

    // Register the exercise immediately so it ALWAYS lands in the session.
    addExercise(name, opt.dataset.muscle, cardio);
    closePicker();

    // For a brand-new custom movement, classify it (muscle + cardio) in the
    // background so any machine/dumbbell/barbell exercise gets tagged correctly
    // without making the add wait on the network.
    if (isNewCustom) enrichExercise(name);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (el.picker.classList.contains("is-open")) closePicker();
    else if (el.restTimer?.classList.contains("is-picking")) setRestPicking(false);
  });

  // History (delegated)
  el.history?.addEventListener("click", (e) => {
    if (e.target.closest('[data-act="toggle-history"]')) {
      historyExpanded = !historyExpanded;
      renderHistory();
      return;
    }
    const li = e.target.closest(".hist");
    if (!li) return;
    if (e.target.closest('[data-act="toggle-hist"]')) {
      const d = li.querySelector(".hist__detail");
      d.hidden = !d.hidden;
    } else if (e.target.closest('[data-act="del-workout"]')) {
      if (confirm("Delete this workout?")) removeEntry("workouts", li.dataset.id);
    } else if (e.target.closest('[data-act="edit-workout"]')) {
      if (session) {
        toast("<strong>Finish or discard your current session first</strong>, then you can edit a logged workout.");
        return;
      }
      const w = getState().workouts.find((x) => x.id === li.dataset.id);
      if (w) {
        startSession(sessionFromWorkout(w)); // already scrolls to the top of the session
        toast(`<strong>Editing “${esc(w.name)}”</strong>: Finish saves your changes to the original entry.`);
      }
    }
  });

  // Re-render history + idle routines when data changes (logged/synced).
  subscribe(() => {
    renderHistory();
    if (!el.idle.hidden) renderIdle();
  });
  window.addEventListener("spotter:plan", () => {
    if (!el.idle.hidden) renderIdle();
  });

  // Quick-start from elsewhere in the app (Split Lab routines, Today's plan
  // day). Jumps to the Dashboard and opens the session prefilled. If a session
  // is already in progress, just show it — never clobber typed sets.
  const quickStart = (makeSession) => {
    const begin = () => {
      if (!session) startSession(makeSession());
    };
    if (location.hash.replace(/^#\/?/, "") !== "dashboard") {
      location.hash = "#/dashboard";
      setTimeout(begin, 60); // let the router reveal the dashboard view first
    } else begin();
  };
  window.addEventListener("spotter:start-routine", (e) => {
    const r = getRoutines().find((x) => x.id === e.detail?.id);
    if (r) quickStart(() => sessionFromRoutine(r));
  });
  window.addEventListener("spotter:start-plan-day", (e) => {
    const day = store.plan?.days?.[e.detail?.index];
    const source = e.detail?.source || (location.hash.replace(/^#\/?/, "") === "today" ? "today" : "dashboard");
    if (day) quickStart(() => sessionFromPlanDay(day, source));
  });

  // Restore an in-progress draft, else show idle.
  const draft = loadDraft();
  if (draft && Array.isArray(draft.exercises) && draft.exercises.length) startSession(draft);
  else showIdle();
  renderHistory();
}

// Start (after all module-level consts/functions above are initialized).
if (el.session && el.idle) init();
