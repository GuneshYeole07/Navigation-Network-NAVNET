import { describe, expect, it } from "vitest";
import { bearing, cumulativeDistances, densify, haversine, pointAlong, projectOnLine } from "../src/utils/geo.js";

describe("geo utils", () => {
  it("haversine: Pune → Mumbai is ~120 km", () => {
    const d = haversine([18.5204, 73.8567], [19.076, 72.8777]);
    expect(d / 1000).toBeGreaterThan(115);
    expect(d / 1000).toBeLessThan(125);
  });

  it("bearing: due east is ~90°", () => {
    expect(bearing([0, 0], [0, 1])).toBeCloseTo(90, 0);
  });

  it("projects a point beside the line and measures progress", () => {
    const line = densify([[18.5, 73.8], [18.5, 73.9]], 200);
    const cum = cumulativeDistances(line);
    const total = cum.at(-1);
    const p = projectOnLine([18.501, 73.85], line, cum); // ~111 m north of the midpoint
    expect(p.distance).toBeGreaterThan(100);
    expect(p.distance).toBeLessThan(125);
    expect(p.along / total).toBeCloseTo(0.5, 1);
  });

  it("pointAlong is the inverse of projection", () => {
    const line = [[18.5, 73.8], [18.6, 73.8], [18.6, 73.9]];
    const cum = cumulativeDistances(line);
    const pt = pointAlong(line, 15000, cum);
    expect(projectOnLine(pt, line, cum).along).toBeCloseTo(15000, -1);
  });

  it("windowed projection ignores far legs of a looping route", () => {
    // Out-and-back route: both legs pass the same spot.
    const line = densify([[18.5, 73.8], [18.5, 73.9], [18.5005, 73.8]], 200);
    const cum = cumulativeDistances(line);
    const p = [18.5003, 73.85];
    const outbound = projectOnLine(p, line, cum, { min: 0, max: 12000 });
    expect(outbound.along).toBeLessThan(12000);
  });

  // A ghat hairpin: up 1 km heading north, a tight bend, back down 40 m to the west heading south.
  const up = densify([[18.40, 73.75], [18.409, 73.75]], 25);
  const down = densify([[18.409, 73.7496], [18.40, 73.7496]], 25);
  const hairpin = [...up, ...down];
  const hcum = cumulativeDistances(hairpin);
  const legEnd = hcum[up.length - 1];

  it("hairpin: a fix between the legs goes on the leg the rider is riding (heading)", () => {
    const p = [18.405, 73.7498]; // midway between the legs, 20 m from each
    const goingUp = projectOnLine(p, hairpin, hcum, null, { from: legEnd - 600, reach: 1000, heading: 0 });
    expect(goingUp.along).toBeLessThan(legEnd);
    const goingDown = projectOnLine(p, hairpin, hcum, null, { from: legEnd + 300, reach: 1000, heading: 180 });
    expect(goingDown.along).toBeGreaterThan(legEnd);
  });

  it("hairpin: a parked rider's GPS wandering towards the other leg doesn't move them onto it", () => {
    const from = projectOnLine([18.4045, 73.75], hairpin, hcum).along; // parked on the way up
    // A few seconds later the fix has drifted 25 m west, nearer the way down; no heading (parked).
    const p = projectOnLine([18.4045, 73.74973], hairpin, hcum, null, { from, reach: 100, expect: from });
    expect(Math.abs(p.along - from)).toBeLessThan(30);
  });

  it("GPS jitter a few metres back doesn't jump the rider to a later pass of the same spot", () => {
    const road = densify([[18.5, 73.8], [18.5, 73.81]], 50);
    const outAndBack = [...road, ...road.slice(0, -1).reverse()];
    const c = cumulativeDistances(outAndBack);
    const from = 300;
    const p = projectOnLine([18.5, 73.8 + 292 / 105600], outAndBack, c, null, { from, reach: 1000, expect: from });
    expect(p.along).toBeLessThan(400); // 8 m back on the way out, not the way back (1.8 km on)
  });
});