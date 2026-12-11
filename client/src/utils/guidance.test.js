import { describe, expect, it } from "vitest";
import { cueDistances, describeStep, maneuversFromSteps, spokenDistance, voiceCues } from "./guidance";

describe("what the rider sees and hears for a maneuver", () => {
  it.each([
    [{ type: "turn", modifier: "left", name: "Karve Road" }, "Turn left", "In 300 metres, turn left onto Karve Road.", "Turn left now"],
    [{ type: "turn", modifier: "slight right" }, "Slight right", "In 300 metres, slight right.", "Slight right now"],
    [{ type: "end of road", modifier: "right", name: "SH 72" }, "Turn right", "In 300 metres, at the end of the road, turn right onto SH 72.", "Turn right now"],
    [{ type: "fork", modifier: "slight left", towards: "Mumbai" }, "Keep left", "In 300 metres, keep left at the fork towards Mumbai.", "Keep left now"],
    [{ type: "roundabout", modifier: "straight", exit: 2, name: "NDA Road" }, "Roundabout, 2nd exit", "In 300 metres, at the roundabout, take the 2nd exit onto NDA Road.", "Take the 2nd exit now"],
    [{ type: "off ramp", modifier: "slight left", towards: "Lonavala" }, "Take the exit", "In 300 metres, take the exit on the left towards Lonavala.", "Take the exit now"],
    [{ type: "continue", modifier: "uturn", name: "NH48" }, "Make a U-turn", "In 300 metres, make a U-turn.", "Make a U-turn now"],
    [{ type: "continue", modifier: "right", name: "Karve Road" }, "Turn right", "In 300 metres, turn right to stay on Karve Road.", "Turn right now"],
  ])("%o", (step, short, ahead, now) => {
    const m = describeStep(step);
    expect(m.short).toBe(short);
    expect(`In 300 metres, ${m.say}.`).toBe(ahead);
    expect(m.now).toBe(now);
  });

  it("shows a road name its voice can't read, but doesn't speak it", () => {
    const m = describeStep({ type: "turn", modifier: "left", name: "सिंहगड रस्ता" });
    expect(m.detail).toBe("onto सिंहगड रस्ता");
    expect(m.say).toBe("turn left");
  });

  it("keeps only the maneuvers a rider acts on, placed on the route", () => {
    const steps = [
      { along: 0, type: "depart", modifier: "right" },
      { along: 120, type: "turn", modifier: "left", name: "A" },
      { along: 400, type: "new name", modifier: "straight", name: "B" },
      { along: 900, type: "continue", modifier: "slight left" },
      { along: 1500, type: "roundabout", modifier: "straight", exit: 1 },
      { along: 1560, type: "exit roundabout", modifier: "straight" },
    ];
    expect(maneuversFromSteps(steps).map((m) => [m.along, m.type])).toEqual([
      [120, "turn"],
      [1500, "roundabout"],
    ]);
  });

  it("says distances the way people do", () => {
    expect(spokenDistance(87)).toBe("90 metres");
    expect(spokenDistance(260)).toBe("250 metres");
    expect(spokenDistance(640)).toBe("600 metres");
    expect(spokenDistance(980)).toBe("1 kilometre");
    expect(spokenDistance(1730)).toBe("1.5 kilometres");
  });
});

describe("when to speak", () => {
  const left = { along: 2000, ...describeStep({ type: "turn", modifier: "left", name: "Karve Road" }) };
  const right = { along: 2050, ...describeStep({ type: "turn", modifier: "right" }) };
  const nav = (progress, extra = {}) => ({ nextTurn: { ...left, distance: left.along - progress }, thenTurn: null, offRoute: false, arrived: false, ...extra });
  // Ride towards the turn at a steady speed, one fix a second: [{ secondsBefore, kind, text }].
  const approach = (kmh, turns = {}) => {
    const s = {};
    const heard = [];
    const v = kmh / 3.6;
    for (let p = 0; p < left.along; p += v) {
      for (const c of voiceCues(nav(p, turns), s, kmh)) heard.push({ before: Math.round((left.along - p) / v), kind: c.kind, text: c.text });
    }
    return heard;
  };

  it.each([25, 50, 100])("at %i km/h: about 25 s ahead, then about 6 s ahead, once each", (kmh) => {
    const heard = approach(kmh);
    expect(heard.map((h) => h.kind)).toEqual(["turn-ahead", "turn-now"]);
    expect(heard[0].before).toBeGreaterThanOrEqual(kmh >= 100 ? 20 : 24);
    expect(heard[0].before).toBeLessThanOrEqual(36);
    expect(heard[1].before).toBeGreaterThanOrEqual(5);
    expect(heard[1].before).toBeLessThanOrEqual(7);
    expect(heard[1].text).toBe("Turn left now.");
  });

  it("on foot, close in", () => {
    const d = cueDistances(5);
    expect(d.now).toBeLessThan(25);
    expect(d.ahead).toBeLessThan(100);
  });

  it("a turn right after another is said with it, and not again on its own", () => {
    const s = {};
    const out = [];
    for (let p = 1000; p < 2000; p += 7) {
      const n = nav(p, { thenTurn: { ...right, distance: right.along - p } });
      out.push(...voiceCues(n, s, 25));
    }
    expect(out.map((c) => c.text)).toEqual(["In 150 metres, turn left onto Karve Road, then turn right.", "Turn left now, then turn right."]);
    // Past the left turn, 7 s before the right one: no "In 50 metres…" (already heard), but its "now".
    const after = (distance) => ({ nextTurn: { ...right, distance }, thenTurn: null, offRoute: false, arrived: false });
    expect(voiceCues(after(48), s, 25)).toEqual([]);
    expect(voiceCues(after(40), s, 25).map((c) => c.text)).toEqual(["Turn right now."]);
    // Two turns 30 m apart are one move: "Turn left now, then turn right", nothing more.
    const t = {};
    const close = { ...right, along: 2030 };
    for (let p = 1900; p < 2000; p += 7) voiceCues(nav(p, { thenTurn: { ...close, distance: close.along - p } }), t, 25);
    expect(voiceCues({ nextTurn: { ...close, distance: 25 }, thenTurn: null, offRoute: false, arrived: false }, t, 25)).toEqual([]);
  });

  it("off route: says so once, no turn cues; arrival once", () => {
    const s = {};
    expect(voiceCues(nav(1900, { offRoute: true }), s, 30).map((c) => c.kind)).toEqual(["off-route"]);
    expect(voiceCues(nav(1900, { offRoute: true }), s, 30)).toEqual([]);
    expect(voiceCues(nav(1990), s, 30).map((c) => c.kind)).toEqual(["back-on-route", "turn-now"]);
    expect(voiceCues({ arrived: true }, s).map((c) => c.kind)).toEqual(["arrived"]);
    expect(voiceCues({ arrived: true }, s)).toEqual([]);
  });
});
