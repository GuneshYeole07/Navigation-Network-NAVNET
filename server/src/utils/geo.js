/**
 * Geodesic helpers used by routing, monitoring and analytics.
 * Coordinates are [lat, lng] in degrees; distances are metres.
 */

const R = 6371000;
const toRad = (d) => (d * Math.PI) / 180;
const toDeg = (r) => (r * 180) / Math.PI;

export function haversine(a, b) {
  const [lat1, lng1] = a;
  const [lat2, lng2] = b;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Initial bearing from a to b, 0–360°. */
export function bearing(a, b) {
  const [lat1, lng1] = a.map(toRad);
  const [lat2, lng2] = b.map(toRad);
  const y = Math.sin(lng2 - lng1) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(lng2 - lng1);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

/** Cumulative distance at each vertex of a polyline. */
export function cumulativeDistances(line) {
  const out = [0];
  for (let i = 1; i < line.length; i++) out.push(out[i - 1] + haversine(line[i - 1], line[i]));
  return out;
}

export function polylineLength(line) {
  const c = cumulativeDistances(line);
  return c[c.length - 1] || 0;
}

/**
 * Project point p onto a polyline.
 * Uses a local equirectangular projection per segment — accurate to well under
 * a metre at convoy scales, and far cheaper than true geodesic projection.
 * Returns { distance: metres from line, along: metres from line start, index: segment }.
 *
 * Optional along-route `window` ({ min, max }): ignore far-away parts of a route that loops
 * back near itself, so progress doesn't "teleport" between legs.
 *
 * Optional `prefer`: where the route goes past the same place more than once (an out-and-back
 * road, a loop ride that ends where it starts, a hairpin whose legs run side by side), every
 * pass within `slack` metres (default 50) of the nearest one is a candidate (each dip in p's
 * distance along the route is a pass), and the one with the lowest score wins. A pass scores
 * its distance from p, plus:
 *   - implausible progress: metres it would mean going back (beyond `tolerance`, default 15 m
 *     of GPS jitter) or getting further than `reach` metres ahead of `from`;
 *   - 1 km if `heading` (degrees, the rider's direction of travel) is given and the pass runs
 *     the other way (more than 120° off): a hairpin's other leg, the way back of an out-and-back;
 *   - a tenth of its distance from the expected progress `expect` (default `from`).
 *   { first: true, heading? }          a rider's first fix: expected at the start of the route.
 *   { from, reach, expect?, heading? } carrying on from progress `from`.
 * Without it, the nearest point wins (a road shared both ways is a tie, and the earlier
 * pass would always win it, even for a rider on the way back).
 */
export function projectOnLine(p, line, cum = cumulativeDistances(line), window = null, prefer = null) {
  if (!line || line.length === 0) return { distance: Infinity, along: 0, index: 0 };
  if (line.length === 1) return { distance: haversine(p, line[0]), along: 0, index: 0 };

  const cosLat = Math.cos(toRad(p[0]));
  const mx = (lng) => toRad(lng) * cosLat * R;
  const my = (lat) => toRad(lat) * R;
  const px = mx(p[1]);
  const py = my(p[0]);
  const skip = (i) => window && (cum[i + 1] < window.min || cum[i] > window.max);
  // Closest point on segment i → (segD, segAlong). No allocation: this runs per segment per fix.
  let segD = 0;
  let segAlong = 0;
  const measure = (i) => {
    const ax = mx(line[i][1]);
    const ay = my(line[i][0]);
    const dx = mx(line[i + 1][1]) - ax;
    const dy = my(line[i + 1][0]) - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
    segD = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
    segAlong = cum[i] + t * (cum[i + 1] - cum[i]);
  };

  let best = { distance: Infinity, along: 0, index: 0 };
  for (let i = 0; i < line.length - 1; i++) {
    if (skip(i)) continue;
    measure(i);
    if (segD < best.distance) best = { distance: segD, along: segAlong, index: i };
  }
  if (!prefer || !Number.isFinite(best.distance)) return best;

  // Passes = the dips in p's distance along the route: segments about as close as the nearest
  // that no neighbouring segment beats. A hairpin's two legs, or an out-and-back's way out and
  // way back, are separate dips even where every segment between them is near too (over the
  // same road the two ways tie exactly, and both count). Each pass is represented by its own
  // nearest point, so the position along the chosen pass stays exact; the lowest score wins.
  const score = passScore(prefer, (i) => toDeg(Math.atan2(mx(line[i + 1][1]) - mx(line[i][1]), my(line[i + 1][0]) - my(line[i][0]))));
  const limit = best.distance + (prefer.slack ?? 50);
  let pick = null;
  let prev = null; // segment i - 1, if near
  let cur = null; // segment i, if near: a dip unless a neighbour is nearer
  const consider = (next) => {
    if (cur && !(prev && prev.distance < cur.distance - 0.01) && !(next && next.distance < cur.distance - 0.01)) {
      if (!pick || score(cur) < score(pick)) pick = cur;
    }
    prev = cur;
    cur = next;
  };
  for (let i = 0; i < line.length - 1; i++) {
    let next = null;
    if (!skip(i)) {
      measure(i);
      if (segD <= limit) next = { distance: segD, along: segAlong, index: i };
    }
    consider(next);
  }
  consider(null);
  return pick;
}

/** Score of a candidate pass { distance, along, index } (see projectOnLine); dir(i) = segment i's bearing. */
function passScore(prefer, dir) {
  const tolerance = prefer.tolerance ?? 15;
  const reach = prefer.reach ?? Infinity;
  const expect = prefer.first ? 0 : (prefer.expect ?? prefer.from);
  const heading = Number.isFinite(prefer.heading) ? prefer.heading : null;
  return (c) => {
    let s = c.distance + 0.1 * Math.abs(c.along - expect);
    if (!prefer.first) s += Math.max(0, prefer.from - tolerance - c.along) + Math.max(0, c.along - prefer.from - reach);
    if (heading != null && Math.abs(((heading - dir(c.index) + 540) % 360) - 180) > 120) s += 1000;
    return s;
  };
}

/** Point at a given distance along a polyline (used by the simulator and seeding). */
export function pointAlong(line, meters, cum = cumulativeDistances(line)) {
  if (meters <= 0) return line[0];
  const total = cum[cum.length - 1];
  if (meters >= total) return line[line.length - 1];
  let i = 1;
  while (cum[i] < meters) i++;
  const seg = cum[i] - cum[i - 1];
  const t = seg === 0 ? 0 : (meters - cum[i - 1]) / seg;
  const [aLat, aLng] = line[i - 1];
  const [bLat, bLng] = line[i];
  return [aLat + (bLat - aLat) * t, aLng + (bLng - aLng) * t];
}

/** Linear densification so straight-line fallback routes still project nicely. */
export function densify(points, stepMeters = 500) {
  const out = [];
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const n = Math.max(1, Math.ceil(haversine(a, b) / stepMeters));
    for (let k = 0; k < n; k++) {
      out.push([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]);
    }
  }
  out.push(points[points.length - 1]);
  return out;
}

export const isValidLatLng = (lat, lng) =>
  Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;

/**
 * Turns derived from route geometry (same algorithm as the client's turn cues).
 * Returns [{ along, type: "slight"|"turn"|"sharp", side, angle }].
 */
export function detectTurns(line, cum = cumulativeDistances(line)) {
  if (!line || line.length < 3) return [];
  const LOOK = 40;
  const turns = [];
  for (let i = 1; i < line.length - 1; i++) {
    const before = pointAlong(line, cum[i] - LOOK, cum);
    const after = pointAlong(line, cum[i] + LOOK, cum);
    if (haversine(before, line[i]) < 10 || haversine(line[i], after) < 10) continue;
    let delta = bearing(line[i], after) - bearing(before, line[i]);
    delta = ((delta + 540) % 360) - 180;
    const a = Math.abs(delta);
    if (a < 30 || a > 170) continue;
    const t = { along: cum[i], angle: Math.round(delta), side: delta > 0 ? "right" : "left", type: a < 55 ? "slight" : a < 125 ? "turn" : "sharp" };
    const last = turns[turns.length - 1];
    if (last && t.along - last.along < 60) {
      if (a > Math.abs(last.angle)) turns[turns.length - 1] = t;
    } else turns.push(t);
  }
  return turns;
}
