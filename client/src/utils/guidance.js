/**
 * Turn-by-turn guidance on the phone: the routing engine's own maneuvers (stored with the trip,
 * see server/src/services/routing.service.js) turned into what the rider sees and hears, when
 * to say it, and the ETA built on the route's planned time.
 *
 * isManeuver, sideOf, plannedTimeline, plannedAt and the pace/ETA functions mirror
 * server/src/utils/guidance.js: keep the two in step.
 */

/**
 * A maneuver the rider has to act on: a turn at a junction, a fork, a ramp, a roundabout, a
 * U-turn. Not: leaving or reaching a stop, a road that only changes its name, going straight on
 * at a crossing, or a gentle bend where the road you're on carries on.
 */
export function isManeuver(s) {
  const mod = s.modifier || "";
  switch (s.type) {
    case "roundabout":
    case "rotary":
    case "on ramp":
    case "off ramp":
      return true; // always a choice: which exit, ramp or main road
    case "continue":
    case "merge":
      return !!mod && mod !== "straight" && !mod.startsWith("slight");
    case "turn":
    case "end of road":
    case "fork":
    case "roundabout turn":
      return !!mod && mod !== "straight";
    default:
      return false; // depart, arrive, waypoint, new name, exit roundabout, notification…
  }
}

export const sideOf = (modifier) => (/left/.test(modifier || "") ? "left" : /right/.test(modifier || "") ? "right" : null);

const ORDINAL = ["", "1st", "2nd", "3rd", "4th", "5th", "6th", "7th", "8th", "9th", "10th"];
// Road names the phone's voice can read (an English voice can't read Devanagari, say): others are shown, not spoken.
const speakable = (name) => !!name && /^[\p{Script=Latin}\p{N}\p{P}\p{Zs}]+$/u.test(name);

/**
 * What to show and say for one step: { type (icon), side, short, detail, say, now, brief }.
 *   short  "Turn left" (screen headline)   detail "onto Karve Road" (screen, second line)
 *   say    "turn left onto Karve Road"     (after "In 300 metres, …")
 *   now    "Turn left now"                 brief "turn left" (after "…, then …")
 */
export function describeStep(s) {
  const mod = s.modifier || "";
  const side = sideOf(mod);
  const name = s.name || null;
  const onto = name ? `onto ${name}` : s.towards ? `towards ${s.towards}` : null;
  const spokenOnto = name ? (speakable(name) ? ` onto ${name}` : "") : s.towards && speakable(s.towards) ? ` towards ${s.towards}` : "";
  const turnWord = mod === "uturn" ? "Make a U-turn" : mod.startsWith("slight") ? `Slight ${side}` : mod.startsWith("sharp") ? `Sharp ${side}` : side ? `Turn ${side}` : "Go straight";
  const type = mod === "uturn" ? "uturn" : mod.startsWith("slight") ? "slight" : mod.startsWith("sharp") ? "sharp" : "turn";
  const lower = (x) => x.charAt(0).toLowerCase() + x.slice(1);

  switch (s.type) {
    case "roundabout":
    case "rotary": {
      const exit = ORDINAL[s.exit] ? `${ORDINAL[s.exit]} exit` : null;
      const short = exit ? `Roundabout, ${exit}` : "Roundabout";
      const act = exit ? `take the ${exit}` : side ? `turn ${side}` : "go straight on";
      return { type: "roundabout", side, short, detail: onto, say: `at the roundabout, ${act}${spokenOnto}`, now: exit ? `Take the ${exit} now` : "Enter the roundabout now", brief: `${act} at the roundabout` };
    }
    case "roundabout turn":
      return { type: "roundabout", side, short: turnWord, detail: "at the roundabout", say: `at the roundabout, ${lower(turnWord)}${spokenOnto}`, now: `${turnWord} now`, brief: lower(turnWord) };
    case "fork":
      return { type: "fork", side, short: `Keep ${side}`, detail: onto ? `at the fork, ${onto}` : "at the fork", say: `keep ${side} at the fork${spokenOnto}`, now: `Keep ${side} now`, brief: `keep ${side}` };
    case "on ramp":
      return { type: "ramp", side, short: "Take the ramp", detail: onto, say: `take the ramp${side ? ` on the ${side}` : ""}${spokenOnto}`, now: "Take the ramp now", brief: "take the ramp" };
    case "off ramp":
      return { type: "ramp", side, short: "Take the exit", detail: onto, say: `take the exit${side ? ` on the ${side}` : ""}${spokenOnto}`, now: "Take the exit now", brief: "take the exit" };
    case "merge":
      return { type: "merge", side, short: `Merge ${side}`, detail: onto, say: `merge ${side}${spokenOnto}`, now: `Merge ${side} now`, brief: `merge ${side}` };
    case "end of road":
      return { type, side, short: turnWord, detail: onto ? `at the end of the road, ${onto}` : "at the end of the road", say: `at the end of the road, ${lower(turnWord)}${spokenOnto}`, now: `${turnWord} now`, brief: lower(turnWord) };
    case "continue":
      if (mod === "uturn") return { type, side: null, short: turnWord, detail: null, say: "make a U-turn", now: "Make a U-turn now", brief: "make a U-turn" };
      return { type, side, short: turnWord, detail: name ? `to stay on ${name}` : null, say: `${lower(turnWord)}${name && speakable(name) ? ` to stay on ${name}` : ""}`, now: `${turnWord} now`, brief: lower(turnWord) };
    default:
      return { type, side, short: turnWord, detail: onto, say: `${lower(turnWord)}${spokenOnto}`, now: `${turnWord} now`, brief: lower(turnWord) };
  }
}

/** The route's maneuvers, ready for the ride screen: [{ along, type, side, short, detail, say, now, brief }]. */
export function maneuversFromSteps(steps, cum) {
  return (steps || [])
    .filter(isManeuver)
    .map((s) => ({ ...describeStep(s), along: s.along ?? cum?.[s.index] ?? 0 }))
    .filter((m, i, all) => i === 0 || m.along > all[i - 1].along);
}

/** "300 metres", "1.5 kilometres": rounded the way a person would say it. */
export function spokenDistance(m) {
  if (m >= 950) {
    const km = Math.round(m / 500) / 2;
    return km === 1 ? "1 kilometre" : `${km} kilometres`;
  }
  const r = m >= 300 ? Math.round(m / 100) * 100 : m >= 100 ? Math.round(m / 50) * 50 : Math.round(m / 10) * 10;
  return `${Math.max(10, r)} metres`;
}

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

/**
 * When to speak, by speed: "In 200 metres, turn left onto …" about 25 s ahead (up to 1 km at
 * highway speed, 60 m on foot), "Turn left now" about 6 s ahead, so there's time to hear it and
 * act. A maneuver that follows within ~10 s is announced with the one before ("…, then keep right").
 */
export function cueDistances(kmh) {
  const v = Math.max(kmh || 0, 3) / 3.6; // standing still: as if walking off
  return { v, ahead: clamp(v * 25, 60, 1000), now: clamp(v * 6, 15, 160), then: Math.max(40, v * 10) };
}

/**
 * What the ride screen should say after this navigation update. `s` remembers what was said
 * (pass the same object every time). Returns [{ kind, text, urgent?, turn?, then? }].
 */
export function voiceCues(nav, s, kmh = 0) {
  const out = [];
  if (!nav) return out;
  if (nav.arrived) {
    if (!s.arrived) {
      s.arrived = true;
      out.push({ kind: "arrived", text: "You have arrived at the destination." });
    }
    return out;
  }
  if (nav.offRoute && !s.offRoute) {
    s.offRoute = true;
    out.push({ kind: "off-route", text: "You are off the route. Head back to the green line.", urgent: true });
  } else if (!nav.offRoute && s.offRoute) {
    s.offRoute = false;
    out.push({ kind: "back-on-route", text: "Back on route." });
  }
  const d = cueDistances(kmh);
  s.ahead ??= new Set();
  s.now ??= new Set();
  // Setting off: which way, once the rider moves off near the start ("Head south-west on
  // Laxmi Road", and the next turn if it comes right after). Moving off: the phone's speed, or
  // progress along the road (a walker's GPS speed can read 1 km/h).
  if (nav.start && !s.started && (kmh >= 4 || nav.progress >= 15)) {
    s.started = true;
    const next = nav.nextTurn && nav.nextTurn.distance > d.now && nav.nextTurn.distance <= d.then ? nav.nextTurn : null;
    if (next) s.ahead.add(next.along);
    const on = speakable(nav.start.name) ? ` on ${nav.start.name}` : "";
    out.push({ kind: "start", text: `Head ${nav.start.heading}${on}${next ? `, then ${next.brief ?? next.short?.toLowerCase()}` : ""}.`, then: next });
  }
  const t = nav.nextTurn;
  if (!t || nav.offRoute) return out;
  const then = nav.thenTurn && nav.thenTurn.along - t.along <= d.then ? nav.thenTurn : null;
  const chain = then ? `, then ${then.brief ?? then.short?.toLowerCase()}` : "";
  // s.ahead / s.now: the maneuvers (by position) already announced / already called "now".
  const said = (cue) => {
    out.push(cue);
    if (!then) return;
    s.ahead.add(then.along); // just heard "…, then turn right": no separate "In 50 metres…" for it
    if (then.along - t.along <= d.now) s.now.add(then.along); // so close it's part of this one
  };
  if (t.distance <= d.now) {
    if (!s.now.has(t.along)) {
      s.now.add(t.along);
      s.ahead.add(t.along);
      said({ kind: "turn-now", text: `${t.now ?? `${t.short} now`}${chain}.`, turn: t, then });
    }
  } else if (t.distance <= d.ahead && t.distance > d.now + d.v * 4 && !s.ahead.has(t.along)) {
    s.ahead.add(t.along);
    said({ kind: "turn-ahead", text: `In ${spokenDistance(t.distance)}, ${t.say ?? t.short?.toLowerCase()}${chain}.`, turn: t, then });
  }
  return out;
}

// ─────────────── Planned time along the route + the rider's pace → ETA ───────────────

/**
 * Planned time along the route, from each step's planned duration (road type, speed limits,
 * junction delays), linear within a step. Without steps (a straight-line route, an old trip)
 * it's the route's average speed.
 *   along[k], at[k]  metres along the route and planned seconds from the start, at each step
 *   town[k]          1 if the stretch from along[k] to along[k+1] is town streets (a junction every
 *                    200 m or closer, from the steps' junction counts), else 0 (open road)
 *   rest[k]          planned seconds from along[k] to the end: [open road, town]
 * Town and open road are learnt apart: traffic and signals slow a group far more against the
 * routing engine's plan in town than out on the highway.
 */
const TOWN_JUNCTIONS_PER_KM = 5;

export function plannedTimeline(steps, total, duration) {
  const along = [0];
  const at = [0];
  const town = [];
  const list = steps || [];
  let t = 0;
  let kind = 0;
  list.forEach((s, i) => {
    const start = Math.min(Math.max(s.along, 0), total);
    if (start > along[along.length - 1]) {
      along.push(start);
      at.push(t);
      town.push(kind);
    }
    const len = Math.min(list[i + 1]?.along ?? total, total) - start;
    kind = Number.isFinite(s.junctions) && len > 0 && s.junctions / (len / 1000) >= TOWN_JUNCTIONS_PER_KM ? 1 : 0;
    t += s.duration || 0;
  });
  along.push(Math.max(total, along[along.length - 1]));
  at.push(list.length && t > 0 ? t : duration > 0 ? duration : total / (40 / 3.6));
  town.push(kind);
  const rest = along.map(() => [0, 0]);
  for (let k = along.length - 2; k >= 0; k--) {
    rest[k] = [...rest[k + 1]];
    rest[k][town[k]] += at[k + 1] - at[k];
  }
  return { along, at, town, rest };
}

/** Index k of the stretch [along[k], along[k+1]) holding `m` metres along the route. */
function stretchAt(tl, m) {
  const { along } = tl;
  let lo = 0;
  let hi = along.length - 1;
  if (m >= along[hi]) return hi - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (along[mid] <= m) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** Planned seconds from the start to `m` metres along the route. */
export function plannedAt(tl, m) {
  const { along, at } = tl;
  const n = along.length - 1;
  if (m <= 0) return 0;
  if (m >= along[n]) return at[n];
  const k = stretchAt(tl, m);
  const span = along[k + 1] - along[k];
  return at[k] + (span > 0 ? ((m - along[k]) / span) * (at[k + 1] - at[k]) : 0);
}

/** Planned seconds from `m` metres to the end: [open road, town]. */
function plannedRest(tl, m) {
  const n = tl.along.length - 1;
  if (m >= tl.along[n]) return [0, 0];
  const k = stretchAt(tl, Math.max(0, m));
  const out = [...tl.rest[k + 1]];
  out[tl.town[k]] += tl.at[k + 1] - plannedAt(tl, Math.max(0, m));
  return out;
}

/** Planned seconds between two points of the route: [open road, town]. */
function plannedBetween(tl, from, to) {
  const a = plannedRest(tl, from);
  const b = plannedRest(tl, to);
  return [Math.max(0, a[0] - b[0]), Math.max(0, a[1] - b[1])];
}

/*
 * ETA = planned time for the road still ahead × this rider's pace against the plan so far,
 * town streets and open road each at their own pace.
 * Pace counts moving time, short waits (signals) and crawling (traffic), but not breaks: a halt
 * longer than BREAK_S is tea, fuel or a regroup, and says nothing about how fast the road goes.
 * The plan starts with PRIOR_S seconds of weight, and recent riding counts more (half-life
 * HALF_LIFE_S of planned time).
 */
const BREAK_S = 120;
const CRAWL_MS = 0.5; // slower than this over a whole halt: stopped, not crawling in traffic
const PRIOR_S = 300;
const HALF_LIFE_S = 1500;
const MAX_GAP_S = 120; // a longer gap between fixes (dead zone, app closed) isn't pace data
const KINDS = ["open", "town"];

export const newPace = () => ({ open: { actual: 0, planned: 0 }, town: { actual: 0, planned: 0 }, halt: null });

/** `actual` seconds spent riding stretches planned at [open, town] seconds (or waiting in `at`). */
function add(pace, actual, split, at) {
  const planned = split[0] + split[1];
  KINDS.forEach((kind, i) => {
    const share = planned > 0 ? split[i] / planned : i === at ? 1 : 0;
    if (!share) return;
    const acc = pace[kind];
    const keep = 0.5 ** (split[i] / HALF_LIFE_S);
    acc.actual = acc.actual * keep + actual * share;
    acc.planned = acc.planned * keep + split[i];
  });
}

/**
 * Learn from one stretch of riding on the route: `from` → `to` metres along it in `dt` seconds.
 * Call it only when both fixes were on the route.
 */
export function learnPace(pace, tl, from, to, dt) {
  if (!pace || !(dt > 0) || dt > MAX_GAP_S || from == null || to == null) return pace;
  const moved = to - from;
  if (moved > 70 * dt) return pace; // faster than 250 km/h: a jump in the map matching, not riding
  const split = moved > 0 ? plannedBetween(tl, from, to) : [0, 0];
  if (moved < 1.4 * dt) {
    // Under 5 km/h: waiting at a signal, crawling in traffic, or a break. Decided when it ends.
    pace.halt ??= { time: 0, split: [0, 0], moved: 0, at: tl.town[stretchAt(tl, Math.max(0, from))] };
    pace.halt.time += dt;
    pace.halt.split = [pace.halt.split[0] + split[0], pace.halt.split[1] + split[1]];
    pace.halt.moved += moved;
    return pace;
  }
  if (pace.halt) {
    // (Waiting before ever setting off is the start of the ride, not the road's pace.)
    const h = pace.halt;
    const started = pace.open.planned + pace.town.planned > 0;
    if ((started && h.time <= BREAK_S) || h.moved >= CRAWL_MS * h.time) add(pace, h.time, h.split, h.at);
    pace.halt = null;
  }
  if (split[0] + split[1] > 0) add(pace, dt, split);
  return pace;
}

/** Actual ÷ planned time on town streets or open road (1 = as planned), between 0.5 and 3. */
export const paceFactor = (pace, kind = "open") => {
  const acc = pace?.[kind];
  return Math.min(3, Math.max(0.5, (PRIOR_S + (acc?.actual || 0)) / (PRIOR_S + (acc?.planned || 0))));
};

/** Seconds to the end of the route from `m` metres along it. */
export function etaFrom(tl, m, pace) {
  const [open, town] = plannedRest(tl, m);
  return open * paceFactor(pace, "open") + town * paceFactor(pace, "town");
}
