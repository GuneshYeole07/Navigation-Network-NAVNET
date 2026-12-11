/**
 * Ground truth: where a rider really is, second by second, riding a real route.
 *
 * Speed comes from the road itself: cruise speed by area (city / open road) with slow traffic
 * variation, capped by curvature (a ghat hairpin can't be taken at 60), with comfortable
 * acceleration and braking, signal stops in town and planned group stops. Riders keep left
 * (India) of the route's centre line. Incidents leave the planned road:
 *   excursion  { at, meters, side, holdS }   into a fuel pump / dhaba off the route and back
 *   missedTurn { at, meters }                carry straight past a turn, U-turn, come back
 *   backtrack  { at, meters, holdS }         turn back along the route (help a friend), return
 */
import { bearing, cumulativeDistances, haversine, projectOnLine } from "../src/utils/geo.js";

const DEG = Math.PI / 180;
const M_PER_DEG = 111320;
export const PUNE_CENTRE = [18.5204, 73.8567];

/** Seeded random numbers, so every run of a scenario is identical. */
export function rng(seed) {
  let s = seed >>> 0 || 1;
  const next = () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
  next.normal = () => {
    const u = Math.max(next(), 1e-12);
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * next());
  };
  next.range = (a, b) => a + (b - a) * next();
  return next;
}

/** Move a [lat, lng] by metres east / north. */
export function offset([lat, lng], east, north) {
  return [lat + north / M_PER_DEG, lng + east / (M_PER_DEG * Math.cos(lat * DEG))];
}

const wrap = (a) => ((a + 540) % 360) - 180;

const CRUISE = {
  BIKE: { city: 32, open: 62 },
  CAR: { city: 30, open: 80 },
  BICYCLE: { city: 15, open: 19 },
  WALKING: { city: 4.8, open: 4.8 },
};
const LATERAL_G = { BIKE: 2.2, CAR: 2.6, BICYCLE: 1.6, WALKING: 9 };
const SIDE_KMH = { BIKE: 18, CAR: 18, BICYCLE: 12, WALKING: 4.5 }; // into a fuel pump / dhaba

export class Road {
  constructor(geometry) {
    this.line = geometry;
    this.cum = cumulativeDistances(geometry);
    this.total = this.cum[this.cum.length - 1];
  }
  /** Point at distance s along the route (binary search: rides query this every second). */
  at(s) {
    const { line, cum } = this;
    if (s <= 0) return line[0];
    if (s >= this.total) return line[line.length - 1];
    let lo = 0;
    let hi = cum.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] <= s) lo = mid;
      else hi = mid;
    }
    const f = cum[hi] === cum[lo] ? 0 : (s - cum[lo]) / (cum[hi] - cum[lo]);
    return [line[lo][0] + (line[hi][0] - line[lo][0]) * f, line[lo][1] + (line[hi][1] - line[lo][1]) * f];
  }
  heading(s) {
    return bearing(this.at(s - 8), this.at(s + 8));
  }
  /** Turn rate (rad/m) around s, from headings 15 m either side. */
  curvature(s) {
    return Math.abs(wrap(bearing(this.at(s), this.at(s + 15)) - bearing(this.at(s - 15), this.at(s)))) * DEG / 15;
  }
  /**
   * Whether carrying straight on at s (a missed turn) leaves the route for `meters`. Not where
   * the straight line runs along another part of the route (a hairpin's other leg): on a real
   * road there's nothing straight ahead there, or the router would have used it.
   */
  straightLeaves(s, meters) {
    const h = this.heading(s - 30);
    for (let d = 60; d <= meters; d += 20) {
      const q = offset(this.at(s), Math.sin(h * DEG) * d, Math.cos(h * DEG) * d);
      const p = projectOnLine(q, this.line, this.cum);
      if (p.distance < 60 && Math.abs(p.along - s) > 100) return false;
    }
    return true;
  }
  isCity(s, towns) {
    const p = this.at(s);
    return towns.some(([c, r]) => haversine(p, c) < r);
  }
}

/** Speed (m/s) the rider aims for at every 10 m of the route. */
function speedProfile(road, { vehicle, stops, towns, rand, signals, speedScale = 1 }) {
  const ds = 10;
  const n = Math.ceil(road.total / ds) + 1;
  const v = new Float64Array(n);
  const cruise = CRUISE[vehicle] || CRUISE.BIKE;
  let traffic = 0.9;
  for (let i = 0; i < n; i++) {
    const s = i * ds;
    if (i % 100 === 0) traffic = Math.min(1.05, Math.max(0.7, 0.8 * traffic + 0.2 * rand.range(0.7, 1.05))); // ~1 km correlation
    const base = ((road.isCity(s, towns) ? cruise.city : cruise.open) * speedScale) / 3.6;
    const k = Math.max(road.curvature(s), 1e-5);
    v[i] = Math.min(base * traffic, Math.sqrt((LATERAL_G[vehicle] || 2.2) / k));
  }
  const holds = new Map(); // profile index -> seconds stopped there
  for (const st of stops) holds.set(Math.round(st.at / ds), st.holdS);
  if (signals) {
    for (let s = 600; s < road.total - 300; s += rand.range(700, 1600)) {
      if (road.isCity(s, towns) && rand() < 0.45) holds.set(Math.round(s / ds), Math.round(rand.range(12, 80)));
    }
  }
  for (const i of holds.keys()) if (i < n) v[i] = 0;
  v[0] = 0;
  v[n - 1] = 0;
  const accel = vehicle === "CAR" ? 1.4 : 1.2;
  const brake = 2.2;
  for (let i = 1; i < n; i++) v[i] = Math.min(v[i], Math.sqrt(v[i - 1] ** 2 + 2 * accel * ds));
  for (let i = n - 2; i >= 0; i--) v[i] = Math.min(v[i], Math.sqrt(v[i + 1] ** 2 + 2 * brake * ds));
  return { v, ds, holds };
}

/**
 * Second-by-second truth for one rider.
 * @returns [{ t, lat, lng, speed (m/s), heading, along (route progress), off (m from route), phase }]
 */
export function ride(road, opts) {
  const { vehicle = "BIKE", startS = 0, rand, keepLeft = 2.0, incidents = [], stops = [], towns = [], signals = true, speedScale = 1, waitS = 0 } = opts;
  const prof = speedProfile(road, { vehicle, stops, towns, rand, signals, speedScale });
  const out = [];
  let t = opts.t0 || 0;
  let s = startS;
  let wobble = 0;
  const done = new Set();
  const lane = (p, h) => offset(p, -Math.cos(h * DEG) * (keepLeft + wobble), Math.sin(h * DEG) * (keepLeft + wobble)); // left of travel
  const push = (p, speed, heading, along, phase) => {
    // Distance from the planned road: only worth measuring when the rider has left it.
    const off = phase === "off-route" ? projectOnLine(p, road.line, road.cum).distance : Math.abs(keepLeft + wobble);
    out.push({ t, lat: p[0], lng: p[1], speed, heading, along, off, phase });
    t += 1;
  };
  // Leave the route and come back: straight out to `to`, wait, straight back to the route.
  const excursion = (from, to, kmh, holdS, along) => {
    const go = (a, b) => {
      const d = haversine(a, b);
      const h = bearing(a, b);
      for (let x = 0; x < d; x += kmh / 3.6) push(offset(a, Math.sin(h * DEG) * x, Math.cos(h * DEG) * x), kmh / 3.6, h, along, "off-route");
    };
    go(from, to);
    for (let k = 0; k < holdS; k++) push(offset(to, rand.normal() * 0.5, rand.normal() * 0.5), 0, null, along, "off-route");
    go(to, from);
  };

  // Waiting at the start for the group (roll call) before riding off.
  for (let k = 0; k < waitS; k++) push(offset(road.at(startS), rand.normal() * 3, rand.normal() * 3), 0, null, startS, "waiting");

  while (s < road.total - 1) {
    wobble = 0.9 * wobble + 0.1 * rand.normal() * 0.6;
    const i = Math.min(prof.v.length - 1, Math.round(s / prof.ds));
    const h = road.heading(s);

    const inc = incidents.find((x, k) => !done.has(k) && s >= x.at);
    if (inc) {
      done.add(incidents.indexOf(inc));
      const here = road.at(s);
      if (inc.type === "excursion") {
        const side = inc.side === "right" ? 90 : -90;
        const to = offset(here, Math.sin((h + side) * DEG) * inc.meters, Math.cos((h + side) * DEG) * inc.meters);
        excursion(here, to, SIDE_KMH[vehicle] || 18, inc.holdS || 0, s);
      } else if (inc.type === "missedTurn") {
        const hIn = road.heading(s - 30); // the way the rider was going before the turn
        const to = offset(here, Math.sin(hIn * DEG) * inc.meters, Math.cos(hIn * DEG) * inc.meters);
        excursion(here, to, Math.min(25, (CRUISE[vehicle] || CRUISE.BIKE).city), 4, s);
      } else if (inc.type === "backtrack") {
        const back = Math.min(inc.meters, s);
        for (let x = 0; x < back; x += 30 / 3.6) push(lane(road.at(s - x), road.heading(s - x) + 180), 30 / 3.6, (road.heading(s - x) + 180) % 360, s - x, "backtrack");
        for (let k = 0; k < (inc.holdS || 0); k++) push(lane(road.at(s - back), h), 0, null, s - back, "backtrack");
        for (let x = back; x > 0; x -= 35 / 3.6) push(lane(road.at(s - x), road.heading(s - x)), 35 / 3.6, road.heading(s - x), s - x, "catch-up");
      }
      continue;
    }

    const hold = prof.holds.get(i);
    if (hold && !done.has(`h${i}`)) {
      done.add(`h${i}`);
      for (let k = 0; k < hold; k++) push(lane(road.at(s), h), 0, null, s, "stopped");
    }
    const v = Math.max(prof.v[i], vehicle === "WALKING" ? 1.2 : 1.5);
    push(lane(road.at(s), h), v, h, s, "riding");
    s += v;
  }
  for (let k = 0; k < (opts.parkS ?? 300); k++) push(lane(road.at(road.total), road.heading(road.total - 10)), 0, null, road.total, "arrived");
  return out;
}
