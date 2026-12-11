/**
 * Route guidance from the routing engine's own turn-by-turn steps (stored on the trip, see
 * routing.service.js): which maneuvers a rider has to act on, and the planned time along the
 * route that the ETA is built on.
 *
 * Mirrored in client/src/utils/guidance.js: keep the two in step.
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

/** Steps placed on the route: each gets `along` (metres from the start) from its geometry vertex. */
export function placeSteps(steps, cum) {
  if (!Array.isArray(steps)) return [];
  return steps.filter((s) => Number.isInteger(s.index) && s.index < cum.length).map((s) => ({ ...s, along: cum[s.index] }));
}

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
