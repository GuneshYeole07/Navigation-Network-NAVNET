import { describe, expect, it } from "vitest";
import { osrmSteps, orsSteps } from "../src/services/routing.service.js";
import { etaFrom, isManeuver, learnPace, newPace, paceFactor, placeSteps, plannedAt, plannedTimeline } from "../src/utils/guidance.js";
import { cumulativeDistances, densify } from "../src/utils/geo.js";

// A 2-leg OSRM route (with a stop on the way), shaped like the real API's response.
const line = [
  [18.52, 73.85],
  [18.521, 73.85],
  [18.522, 73.85],
  [18.522, 73.851],
  [18.522, 73.852],
  [18.523, 73.852],
];
const at = (i) => [line[i][1], line[i][0]]; // OSRM is [lng, lat]
const step = (i, type, modifier, extra = {}) => ({ maneuver: { location: at(i), type, modifier, ...extra.m }, name: extra.name ?? "", duration: extra.d ?? 10, ...extra.s });

describe("turn-by-turn steps from OSRM", () => {
  it("pins every maneuver to its vertex on the overview geometry", () => {
    const legs = [
      { steps: [step(0, "depart", "right", { name: "Bajirao Road" }), step(2, "turn", "right", { name: "Karve Road", d: 30 }), step(4, "arrive", null, { m: { bearing_before: 90 } })] },
      { steps: [step(4, "depart", "left", { m: { bearing_after: 0 } }), step(5, "arrive", null)] },
    ];
    const s = osrmSteps(legs, line);
    expect(s.map((x) => [x.index, x.type])).toEqual([
      [0, "depart"],
      [2, "turn"],
      [4, "waypoint"], // the stop on the way: arrive + depart, the route carries on (90° → 0°)
    ]);
    expect(s[1]).toMatchObject({ modifier: "right", name: "Karve Road", duration: 30 });
  });

  it("a stop where the route doubles back becomes a U-turn", () => {
    const legs = [
      { steps: [step(0, "depart", null), step(3, "arrive", null, { m: { bearing_before: 90 } })] },
      { steps: [step(3, "depart", null, { m: { bearing_after: 268 } }), step(5, "arrive", null)] },
    ];
    expect(osrmSteps(legs, line)[1]).toMatchObject({ index: 3, type: "continue", modifier: "uturn" });
  });

  it("a road ridden twice: maneuvers are found in order, never pulled back to the first pass", () => {
    const outAndBack = [...line, ...line.slice(0, -1).reverse()];
    const legs = [{ steps: [step(0, "depart", null), step(2, "turn", "left"), step(5, "continue", "uturn"), step(2, "turn", "right"), step(0, "arrive", null)] }];
    const s = osrmSteps(legs, outAndBack);
    expect(s.map((x) => x.index)).toEqual([0, 2, 5, 8]); // the second visit of vertex 2 is index 8
  });

  it("drops a maneuver that isn't on the geometry instead of misplacing it", () => {
    const legs = [{ steps: [step(0, "depart", null), { maneuver: { location: [73.9, 18.6], type: "turn", modifier: "left" }, duration: 5 }, step(5, "arrive", null)] }];
    expect(osrmSteps(legs, line).map((x) => x.type)).toEqual(["depart"]);
  });

  it("keeps signs and roundabout exits, trims what it stores", () => {
    const legs = [{ steps: [step(1, "roundabout", "straight", { m: { exit: 2 }, s: { destinations: "Mumbai, Lonavala" } }), step(3, "off ramp", "slight left", { name: "x".repeat(300) })] }];
    const [r, o] = osrmSteps(legs, line);
    expect(r).toMatchObject({ type: "roundabout", exit: 2, towards: "Mumbai, Lonavala" });
    expect(o.name).toHaveLength(100);
  });

  it("maps OpenRouteService instructions onto the same vocabulary", () => {
    const segments = [
      {
        steps: [
          { type: 11, name: "-", duration: 5, way_points: [0, 1] },
          { type: 0, name: "Karve Road", duration: 30, way_points: [1, 3] },
          { type: 7, name: "", exit_number: 3, duration: 20, way_points: [3, 4] },
          { type: 13, name: "NH48", duration: 60, way_points: [4, 5] },
          { type: 10, name: "", duration: 0, way_points: [5, 5] },
        ],
      },
    ];
    expect(orsSteps(segments, 6)).toEqual([
      { index: 0, duration: 5, type: "depart" },
      { index: 1, duration: 30, type: "turn", modifier: "left", name: "Karve Road" },
      { index: 3, duration: 20, type: "roundabout", exit: 3 },
      { index: 4, duration: 60, type: "fork", modifier: "slight right", name: "NH48" },
    ]);
  });
});

describe("which steps a rider has to act on", () => {
  it.each([
    [{ type: "turn", modifier: "left" }, true],
    [{ type: "turn", modifier: "slight right" }, true],
    [{ type: "turn", modifier: "straight" }, false], // straight on at a crossing
    [{ type: "new name", modifier: "slight left" }, false], // same road, new name
    [{ type: "continue", modifier: "slight left" }, false], // a bend, the road carries on
    [{ type: "continue", modifier: "left" }, true], // turn to stay on the road
    [{ type: "continue", modifier: "uturn" }, true],
    [{ type: "fork", modifier: "slight left" }, true],
    [{ type: "merge", modifier: "slight right" }, false],
    [{ type: "roundabout", modifier: "straight", exit: 2 }, true], // always: which exit
    [{ type: "exit roundabout", modifier: "right" }, false], // said when entering it
    [{ type: "off ramp", modifier: "slight left" }, true],
    [{ type: "depart", modifier: "right" }, false],
    [{ type: "waypoint" }, false],
  ])("%o → %s", (s, want) => expect(isManeuver(s)).toBe(want));
});

describe("planned time along the route", () => {
  const road = densify([[18.5, 73.8], [18.5, 73.9]], 100); // ~10.5 km
  const cum = cumulativeDistances(road);
  const total = cum.at(-1);
  const half = cum.findIndex((c) => c >= total / 2);
  // A slow first half (town: 600 s) and a fast second half (highway: 200 s).
  const steps = placeSteps([{ index: 0, duration: 600, type: "depart" }, { index: half, duration: 200, type: "new name" }], cum);
  const tl = plannedTimeline(steps, total, 900);

  it("follows each stretch's own planned speed", () => {
    expect(plannedAt(tl, 0)).toBe(0);
    expect(plannedAt(tl, cum[half])).toBeCloseTo(600, 5);
    expect(plannedAt(tl, (cum[half] + total) / 2)).toBeCloseTo(700, 0);
    expect(plannedAt(tl, total)).toBeCloseTo(800, 5); // the steps' sum, not the summary's 900
    expect(plannedAt(tl, total + 500)).toBeCloseTo(800, 5);
  });

  it("without steps, the route's average speed", () => {
    const flat = plannedTimeline([], total, 900);
    expect(plannedAt(flat, total / 2)).toBeCloseTo(450, 5);
    expect(plannedTimeline(null, 10000, 0).at.at(-1)).toBeCloseTo(900, 0); // 40 km/h if nothing is known
  });

  it("the ETA scales the plan by the rider's pace", () => {
    const pace = newPace();
    expect(etaFrom(tl, cum[half], pace)).toBeCloseTo(200, 5); // no riding yet: as planned
    // Riding the town half at half the planned speed, one fix every 5 s.
    const n = 120;
    for (let i = 0; i < n; i++) learnPace(pace, tl, (cum[half] * i) / n, (cum[half] * (i + 1)) / n, 10);
    expect(paceFactor(pace)).toBeGreaterThan(1.5);
    expect(etaFrom(tl, cum[half], pace)).toBeGreaterThan(300);
  });
});

describe("learning a rider's pace", () => {
  const tl = plannedTimeline([], 10000, 1000); // 10 m/s planned
  const ride = (pace, from, metres, seconds, every = 5) => {
    for (let t = 0; t < seconds; t += every) learnPace(pace, tl, from + (metres * t) / seconds, from + (metres * (t + every)) / seconds, every);
    return from + metres;
  };

  it("as planned → factor 1; twice as slow → towards 2", () => {
    const p = newPace();
    ride(p, 0, 3000, 300);
    expect(paceFactor(p)).toBeCloseTo(1, 5);
    const q = newPace();
    const m = ride(q, 0, 3000, 600);
    expect(paceFactor(q)).toBeGreaterThan(1.4); // 5 planned minutes in: the plan still holds some weight
    ride(q, m, 7000, 1400);
    expect(paceFactor(q)).toBeGreaterThan(1.65); // 17 planned minutes: mostly the rider's own pace
  });

  it("a red light counts, a tea break doesn't, waiting at the start doesn't", () => {
    const signal = newPace();
    let m = ride(signal, 0, 1000, 100);
    for (let t = 0; t < 60; t += 5) learnPace(signal, tl, m, m, 5); // 1 min at a signal
    ride(signal, m, 1000, 100);
    expect(paceFactor(signal)).toBeGreaterThan(1.05);

    const tea = newPace();
    m = ride(tea, 0, 1000, 100);
    for (let t = 0; t < 900; t += 5) learnPace(tea, tl, m, m, 5); // 15 min tea
    ride(tea, m, 1000, 100);
    expect(paceFactor(tea)).toBeCloseTo(1, 5);

    const start = newPace();
    for (let t = 0; t < 90; t += 5) learnPace(start, tl, 0, 0, 5); // waiting for the group
    ride(start, 0, 1000, 100);
    expect(paceFactor(start)).toBeCloseTo(1, 5);
  });

  it("crawling in a jam is real travel time", () => {
    const p = newPace();
    let m = ride(p, 0, 1000, 100);
    m = ride(p, m, 300, 300); // 300 m in 5 min (3.6 km/h)
    ride(p, m, 1000, 100);
    expect(paceFactor(p)).toBeGreaterThan(1.2);
  });

  it("ignores long gaps (dead zone) and impossible jumps (map matching)", () => {
    const p = newPace();
    learnPace(p, tl, 0, 3000, 600); // 10 min without fixes
    learnPace(p, tl, 3000, 6000, 10); // 3 km in 10 s
    expect(p).toEqual(newPace());
  });

  it("town streets and open road are learnt apart", () => {
    // 2 km of town (20 junctions per km), then 8 km of open road (1 per km); 100 s + 400 s planned.
    const road = densify([[18.5, 73.8], [18.5, 73.9]], 100);
    const cum = cumulativeDistances(road);
    const total = cum.at(-1);
    const k = cum.findIndex((c) => c >= 2000);
    const steps = placeSteps([{ index: 0, duration: 100, type: "depart", junctions: 40 }, { index: k, duration: 400, type: "new name", junctions: 8 }], cum);
    const mixed = plannedTimeline(steps, total, 500);
    expect(mixed.town.slice(0, 2)).toEqual([1, 0]);
    const p = newPace();
    // Town at a third of the planned speed (signals, traffic): 300 s for 100 s planned.
    for (let t = 0; t < 300; t += 5) learnPace(p, mixed, (cum[k] * t) / 300, (cum[k] * (t + 5)) / 300, 5);
    expect(paceFactor(p, "town")).toBeGreaterThan(1.2);
    expect(paceFactor(p, "open")).toBe(1); // nothing learnt about the open road yet
    // What's left is all open road: planned as is, not at the town's crawl.
    expect(etaFrom(mixed, cum[k], p)).toBeCloseTo(plannedAt(mixed, total) - plannedAt(mixed, cum[k]), 0);
  });

  it("stays between 0.5 and 3", () => {
    expect(paceFactor({ open: { actual: 1e6, planned: 1 } })).toBe(3);
    expect(paceFactor({ open: { actual: 1, planned: 1e6 } })).toBe(0.5);
  });
});
