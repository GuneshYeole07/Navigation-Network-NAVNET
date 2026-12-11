import { describe, expect, it } from "vitest";
import { navStep, prepareRoute } from "./useRideNav";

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
