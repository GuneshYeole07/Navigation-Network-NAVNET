import { describe, expect, it } from "vitest";
import { navStep, prepareRoute } from "./useRideNav";
import { voiceCues } from "../utils/guidance";

// Out and back on one road (5.3 km east, then the same road home): the way back has exactly
// the way out's geometry, and the destination is the start.
const road = Array.from({ length: 11 }, (_, i) => [18.5308, 73.8475 + i * 0.005]);
const trip = { routeGeometry: [...road, ...road.slice(0, -1).reverse()], checkpoints: [], routeDistance: 10543, routeDuration: 900 };
const route = prepareRoute(trip);
const fix = (lng, i, extra = {}) => ({ lat: 18.5308, lng, speed: 40, timestamp: 1_000_000 + i * 24_000, ...extra });

describe("on-device navigation on routes that pass the same place twice", () => {
  it("a rider waiting at the start of a loop ride hasn't arrived", () => {
    const state = {};
    for (let i = 0; i < 5; i++) {
      const nav = navStep(route, trip, fix(73.8475 + i * 0.00002, i, { speed: 0 }), state);
      expect(nav.arrived).toBe(false);
      expect(nav.percent).toBeLessThan(1);
    }
  });

  it("riding home on the same road counts as progress, then arrives", () => {
    const state = {};
    const lngs = [...Array.from({ length: 21 }, (_, i) => 73.8475 + i * 0.0025), ...Array.from({ length: 20 }, (_, i) => 73.895 - i * 0.0025)];
    let last = -1;
    lngs.forEach((lng, i) => {
      const nav = navStep(route, trip, fix(lng, i), state);
      expect(nav.progress, `fix ${i}`).toBeGreaterThanOrEqual(last);
      expect(nav.arrived, `fix ${i}`).toBe(i === lngs.length - 1);
      last = nav.progress;
    });
  });

  it("reopened on the way home, the app picks up from the server's progress", () => {
    const nav = navStep(route, trip, fix(73.875, 0), {}, { progress: 7600 });
    expect(nav.progress).toBeGreaterThan(7000); // the way back, not 2.6 km into the way out
    expect(nav.remaining).toBeLessThan(3500);
  });

  it("trusts the server when it says the rider has arrived", () => {
    expect(navStep(route, trip, fix(73.8476, 0), {}, { progress: 10543, arrived: true }).arrived).toBe(true);
  });
});

// A town street grid: 1 km east, left (north) 200 m, right (east) 120 m to the destination.
// The routing engine's steps come with the trip, placed on the route (`along`).
const grid = [
  ...Array.from({ length: 11 }, (_, i) => [18.52, 73.85 + i * 0.000948]), // ~1 km east
  [18.521, 73.85948],
  [18.5218, 73.85948], // ~200 m north
  [18.5218, 73.86062], // ~120 m east
];
const gridTrip = {
  routeGeometry: grid,
  checkpoints: [],
  routeDistance: 1320,
  routeDuration: 200,
  routeSteps: [
    { index: 0, along: 0, duration: 120, type: "depart", modifier: "right" },
    { index: 10, along: 1000, duration: 50, type: "turn", modifier: "left", name: "Laxmi Road" },
    { index: 12, along: 1200, duration: 30, type: "turn", modifier: "right", name: "Kumthekar Road" },
  ],
};

describe("on-device navigation with the routing engine's maneuvers", () => {
  const r = prepareRoute(gridTrip);
  const step = (state, lat, lng, i, speed = 25) => navStep(r, gridTrip, { lat, lng, speed, timestamp: 1_000_000 + i * 5000 }, state);

  it("the next turn is a real junction, with its road name and the one after it", () => {
    const nav = step({}, 18.52, 73.8538, 0);
    expect(nav.nextTurn).toMatchObject({ type: "turn", side: "left", short: "Turn left", detail: "onto Laxmi Road" });
    expect(nav.nextTurn.distance).toBeGreaterThan(550);
    expect(nav.thenTurn).toMatchObject({ side: "right", detail: "onto Kumthekar Road" });
  });

  it("near the end, 'arrived' waits for the last turn (destination 150 m away, but round the corner)", () => {
    const state = {};
    expect(step(state, 18.5214, 73.85948, 0).arrived).toBe(false); // 140 m from the end, right turn still ahead
    expect(step(state, 18.5218, 73.8604, 1).arrived).toBe(true); // turned, at the destination
  });

  it("setting off: 'Head east on Tilak Road' once the rider moves off, and only once", () => {
    const named = { ...gridTrip, routeSteps: [{ ...gridTrip.routeSteps[0], name: "Tilak Road" }, ...gridTrip.routeSteps.slice(1)] };
    const r2 = prepareRoute(named);
    expect(r2.start).toEqual({ heading: "east", name: "Tilak Road" });
    const state = {};
    const said = {};
    const at = (lng, i, speed) => navStep(r2, named, { lat: 18.52, lng, speed, timestamp: 1_000_000 + i * 5000 }, state);
    expect(voiceCues(at(73.85, 0, 0), said, 0)).toEqual([]); // waiting at the start
    expect(voiceCues(at(73.8501, 1, 12), said, 12).map((c) => c.text)).toEqual(["Head east on Tilak Road."]);
    expect(voiceCues(at(73.8502, 2, 14), said, 14)).toEqual([]);
    expect(at(73.8515, 3, 20).start).toBeNull(); // 150 m in: well under way

    // A walker whose GPS speed reads 1 km/h: told once they're 15 m down the road.
    const walk = {};
    const w = {};
    const step2 = (lng, i) => navStep(r2, named, { lat: 18.52, lng, speed: 1, timestamp: 1_000_000 + i * 5000 }, walk);
    expect(voiceCues(step2(73.85005, 0), w, 1)).toEqual([]);
    expect(voiceCues(step2(73.8502, 1), w, 1).map((c) => c.text)).toEqual(["Head east on Tilak Road."]);
  });

  it("a turn a few metres from the start (the pin is at a junction) is part of setting off", () => {
    const atJunction = {
      ...gridTrip,
      routeSteps: [gridTrip.routeSteps[0], { index: 0, along: 3, duration: 1, type: "turn", modifier: "right", name: "Tilak Road" }, ...gridTrip.routeSteps.slice(1)],
    };
    const r2 = prepareRoute(atJunction);
    expect(r2.turns.map((t) => t.along)).toEqual([1000, 1200]); // not "turn right" 3 m away
    expect(r2.start).toEqual({ heading: "east", name: "Tilak Road" });
  });

  it("the organiser's pin counts as the destination too (a temple up a lane, 400 m from where the road ends)", () => {
    for (const pinned of [
      { ...gridTrip, destination: { lat: 18.5254, lng: 73.86062 } }, // the live trip view
      { ...gridTrip, destLat: 18.5254, destLng: 73.86062 }, // the trip as the API returns it
    ]) {
      const state = {};
      const at = (lat, lng, i) => navStep(r, pinned, { lat, lng, speed: 15, timestamp: 1_000_000 + i * 5000 }, state);
      expect(at(18.52, 73.8595, 0).arrived).toBe(false); // at the first turn, 1 km in
      expect(at(18.5254, 73.86062, 60).arrived).toBe(true); // took a lane straight up to the temple
    }
  });

  it("the ETA follows the plan, then the rider's own pace", () => {
    const state = {};
    const first = step(state, 18.52, 73.85, 0, 0);
    expect(first.etaSeconds).toBeCloseTo(200, -1); // as planned
    // Riding the first 600 m well below the planned speed (12 s planned per 100 m, taking 20 s).
    let nav;
    for (let i = 1; i <= 6; i++) nav = navStep(r, gridTrip, { lat: 18.52, lng: 73.85 + i * 0.000948, speed: 18, timestamp: 1_000_000 + i * 20000 }, state);
    const planned = 200 - (600 / 1000) * 120; // what the plan says is left
    // A minute of planned riding against the plan's own 5 minutes of weight: the ETA has moved
    // towards the rider's pace, not jumped there.
    expect(nav.etaSeconds).toBeGreaterThan(planned * 1.1);
    expect(nav.etaSeconds).toBeLessThan(planned * 1.5);
  });
});
