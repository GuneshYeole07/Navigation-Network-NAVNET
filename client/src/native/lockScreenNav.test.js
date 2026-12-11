import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { LiveActivity } = vi.hoisted(() => ({ LiveActivity: { show: vi.fn(async () => ({ shown: true })), end: vi.fn(async () => {}) } }));
vi.mock("./platform", () => ({ platform: "ios", LiveActivity }));

import { ARRIVED_LINGER_S, describeNav, iosLockScreen, lockScreenUpdater, turnSymbol } from "./lockScreenNav";

const trip = { name: "Lonavala ride", destination: { name: "Lonavala, Maharashtra" } };
const base = { remaining: 12400, eta: new Date("2026-11-18T10:05:00Z"), arrived: false, offRoute: false, nextTurn: null, nextCheckpoint: null };

describe("lock-screen navigation text", () => {
  it("shows the next turn with distance, km to go and arrival", () => {
    const r = describeNav({ ...base, nextTurn: { type: "turn", side: "left", distance: 238 }, nextCheckpoint: { name: "Chai stop", distance: 1800 } }, trip);
    expect(r.title).toMatch(/left/i);
    expect(r.title).toMatch(/240 m/);
    expect(r.body).toMatch(/12 km to go/);
    expect(r.body).toMatch(/then Chai stop/);
  });
  it("warns when off route and says when arrived", () => {
    expect(describeNav({ ...base, offRoute: true, offRouteBy: 180 }, trip).title).toMatch(/Off route/);
    expect(describeNav({ ...base, arrived: true }, trip).title).toBe("You've arrived at Lonavala");
  });
  it("gives the iPhone Live Activity a picture and the distance in the title", () => {
    expect(describeNav({ ...base, nextTurn: { type: "turn", side: "left", distance: 238 } }, trip)).toMatchObject({ symbol: "arrow.turn.up.left", short: "240 m", arrived: false });
    expect(describeNav({ ...base, nextCheckpoint: { name: "Chai stop", distance: 1800 } }, trip)).toMatchObject({ title: "1.8 km to Chai stop", symbol: "arrow.up", short: "1.8 km" });
    // A turn more than 3 km off: keep going straight, and the Dynamic Island shows km to go.
    expect(describeNav({ ...base, nextTurn: { type: "turn", side: "right", distance: 8000 } }, trip)).toMatchObject({ title: "Continue to Lonavala", symbol: "arrow.up", short: "12 km" });
    expect(describeNav({ ...base, offRoute: true, offRouteBy: 180 }, trip)).toMatchObject({ symbol: "exclamationmark.triangle.fill", short: "Off route" });
    expect(describeNav({ ...base, arrived: true }, trip)).toMatchObject({ symbol: "flag.checkered", short: "Arrived", arrived: true });
  });
  it("matches each kind of turn to the ride strip's picture", () => {
    expect(turnSymbol({ type: "slight", side: "right" })).toBe("arrow.up.right");
    expect(turnSymbol({ type: "sharp", side: "left" })).toBe("arrow.turn.up.left");
    expect(turnSymbol({ type: "ramp", side: "left" })).toBe("arrow.up.left");
    expect(turnSymbol({ type: "fork", side: "right" })).toBe("arrow.up.right");
    expect(turnSymbol({ type: "fork" })).toBe("arrow.triangle.branch");
    expect(turnSymbol({ type: "merge", side: "left" })).toBe("arrow.triangle.merge");
    expect(turnSymbol({ type: "uturn", side: "right" })).toBe("arrow.uturn.left");
    expect(turnSymbol({ type: "roundabout", short: "Take the 2nd exit" })).toBe("arrow.triangle.turn.up.right.circle");
    expect(turnSymbol({ type: "turn" })).toBe("arrow.up");
  });
});

describe("lock-screen updates", () => {
  const state = (title, extra = {}) => ({ title, body: "12 km to go", symbol: "arrow.up", short: "1 km", arrived: false, ...extra });
  let target;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-11T10:00:00Z"));
    target = { show: vi.fn(), clear: vi.fn() };
  });
  afterEach(() => vi.useRealTimers());

  it("sends at once, then at most every 3 s and only when the words change", () => {
    const u = lockScreenUpdater(target);
    u.set(state("Turn left in 300 m"));
    u.set(state("Turn left in 300 m"));
    expect(target.show).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    u.set(state("Turn left in 280 m"));
    vi.advanceTimersByTime(1000);
    u.set(state("Turn left in 260 m"));
    vi.advanceTimersByTime(999);
    expect(target.show).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    // The latest words go out when the 3 s are up; the ones in between are skipped.
    expect(target.show).toHaveBeenCalledTimes(2);
    expect(target.show).toHaveBeenLastCalledWith(state("Turn left in 260 m"));
  });

  it("sends arrival at once and clears only what it showed", () => {
    const u = lockScreenUpdater(target);
    u.set(null);
    expect(target.clear).not.toHaveBeenCalled();
    u.set(state("Turn left in 20 m"));
    u.set(state("You've arrived at Lonavala", { arrived: true }));
    expect(target.show).toHaveBeenCalledTimes(2);
    u.set(null);
    u.set(null);
    expect(target.clear).toHaveBeenCalledTimes(1);
  });

  it("drops a held update when taken off the lock screen", () => {
    const u = lockScreenUpdater(target);
    u.set(state("Turn left in 300 m"));
    u.set(state("Turn left in 280 m"));
    u.set(null);
    vi.advanceTimersByTime(5000);
    expect(target.show).toHaveBeenCalledTimes(1);
    expect(target.clear).toHaveBeenCalledTimes(1);
  });
});

describe("iPhone Live Activity", () => {
  beforeEach(() => vi.clearAllMocks());

  it("updates it while riding and ends it on arrival, leaving the arrival up for a while", async () => {
    await iosLockScreen.show(describeNav({ ...base, nextTurn: { type: "turn", side: "left", distance: 238 } }, trip));
    expect(LiveActivity.show).toHaveBeenCalledWith(expect.objectContaining({ title: "Turn left in 240 m", symbol: "arrow.turn.up.left" }));
    await iosLockScreen.show(describeNav({ ...base, arrived: true }, trip));
    expect(LiveActivity.end).toHaveBeenCalledWith(expect.objectContaining({ title: "You've arrived at Lonavala", dismissAfterSeconds: ARRIVED_LINGER_S }));
    expect(ARRIVED_LINGER_S).toBe(600);
  });

  it("never lets an end overtake the show before it", async () => {
    let finishShow;
    LiveActivity.show.mockImplementationOnce(() => new Promise((resolve) => (finishShow = resolve)));
    iosLockScreen.show(describeNav({ ...base, nextCheckpoint: { name: "Chai stop", distance: 1800 } }, trip));
    const ended = iosLockScreen.clear();
    await vi.waitFor(() => expect(LiveActivity.show).toHaveBeenCalled());
    expect(LiveActivity.end).not.toHaveBeenCalled();
    finishShow({ shown: true });
    await ended;
    expect(LiveActivity.end).toHaveBeenCalledWith({});
  });

  it("keeps going after a failed call", async () => {
    LiveActivity.show.mockRejectedValueOnce(new Error("not on screen"));
    await iosLockScreen.show(describeNav(base, trip));
    await iosLockScreen.clear();
    expect(LiveActivity.end).toHaveBeenCalledTimes(1);
  });
});
