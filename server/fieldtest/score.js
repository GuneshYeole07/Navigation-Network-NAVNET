/**
 * Scoring: what NavNet said (server + phone) against what really happened (motion.js truth).
 * Every alert is checked against the truth around its time; every truth episode (off route,
 * turning back, falling behind…) is checked for an alert. Tolerances are stated inline.
 */
import { haversine, projectOnLine } from "../src/utils/geo.js";

export const pct = (xs, p) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/** Truth sample of rider r at absolute time ms (clamped to the ride). */
export const truthAt = (r, ms) => r.truth[Math.max(0, Math.min(r.truth.length - 1, Math.round((ms - r.t0) / 1000)))];
const truthWindow = (r, from, to) => {
  const a = Math.max(0, Math.round((from - r.t0) / 1000));
  const b = Math.min(r.truth.length - 1, Math.round((to - r.t0) / 1000));
  return a <= b ? r.truth.slice(a, b + 1) : [];
};

/** When the rider really reached the destination (within 150 m along the route, having ridden it). */
export function truthArrival(r, total) {
  let far = 0;
  for (const x of r.truth) {
    far = Math.max(far, x.along);
    if (far >= total / 2 && x.along >= total - 150 && x.phase !== "off-route" && x.phase !== "backtrack") return r.t0 + x.t * 1000;
  }
  return null;
}

/** Contiguous stretches where cond(x) holds for at least minS seconds. */
function episodes(r, cond, minS = 15) {
  const out = [];
  let start = null;
  r.truth.forEach((x, i) => {
    if (cond(x) && start == null) start = i;
    if ((!cond(x) || i === r.truth.length - 1) && start != null) {
      if (i - start >= minS) out.push({ from: r.t0 + r.truth[start].t * 1000, to: r.t0 + r.truth[i].t * 1000 });
      start = null;
    }
  });
  return out;
}

// Where a rider must act (judged here independently of the app's own filter): a turn at a
// junction, a fork, a ramp, a roundabout (always: which exit), a U-turn. Not a road changing its
// name, straight on at a crossing, a slight bend where the same road carries on, leaving a
// roundabout (said when entering it), or setting off / arriving.
const ALWAYS = new Set(["roundabout", "rotary", "on ramp", "off ramp"]);
const WITH_TURN = new Set(["turn", "end of road", "fork", "roundabout turn", "merge", "continue"]);
const relevant = (s) =>
  ALWAYS.has(s.type) ||
  (WITH_TURN.has(s.type) && s.modifier && s.modifier !== "straight" && !((s.type === "continue" || s.type === "merge") && /slight/.test(s.modifier)));

/** Maneuvers a rider needs to hear about, placed on the route (in route order). */
export function maneuvers(steps, road) {
  let from = 0;
  return steps
    .filter(relevant)
    .map((s) => {
      // In order along the route (a road ridden twice must not pull a later maneuver back).
      const p = projectOnLine(s.location, road.line, road.cum, { min: from - 50, max: Infinity });
      from = p.along;
      return { ...s, along: p.along, side: /left/.test(s.modifier) ? "left" : /right/.test(s.modifier) ? "right" : s.modifier };
    });
}

const etaStats = (b) => Object.fromEntries(Object.entries(b).map(([k, v]) => [k, v.length ? { mae: mean(v.map((e) => Math.abs(e.err))), bias: mean(v.map((e) => e.err)), rel: mean(v.map((e) => e.rel)), n: v.length } : null]));

export function scoreRider(r, ctx) {
  const { road, alerts, results, checkpoints, limitKmh, leader, mans } = ctx;
  const total = road.total;
  const arriveT = truthArrival(r, total);
  const mine = results.filter((x) => x.userId === r.userId);
  const live = mine.filter((x) => x.kind === "live" && !x.ignored);

  // Server progress vs truth, at the fix's own time (phone clock offset removed).
  const progErr = [];
  const progErrOff = [];
  for (const x of live) {
    const tr = truthAt(r, x.recordedAt - (r.clockOffsetMs || 0));
    (tr.phase === "off-route" ? progErrOff : progErr).push(Math.abs(x.member.progress - tr.along));
  }
  // Phone (on-device navigation) progress vs truth.
  const navErr = [];
  const navOffFalse = [];
  for (const n of r.phone.navLog) {
    const tr = truthAt(r, n.ts - (r.clockOffsetMs || 0));
    if (tr.phase === "off-route") continue;
    navErr.push(Math.abs(n.progress - tr.along));
    if (n.offRoute && tr.off < 80) navOffFalse.push(n); // phone says off route (120 m) while within 80 m of it
  }

  // Alerts: judged against the truth around the moment they were raised.
  const judged = [];
  for (const a of alerts.filter((a) => a.userId === r.userId)) {
    const w = (s) => truthWindow(r, a.t - s * 1000, a.t);
    let ok;
    switch (a.type) {
      case "OFF_ROUTE": ok = w(90).some((x) => x.off > 250); break; // 300 m rule, 50 m GPS slack
      case "WRONG_DIRECTION": ok = truthWindow(r, a.t - 150000, a.t + 10000).some((x) => x.phase === "backtrack"); break;
      case "OVERSPEED": ok = w(20).some((x) => x.speed * 3.6 > limitKmh - 3); break;
      case "STATIONARY": {
        const win = w(300);
        const still = win.length > 250 && win.every((x) => x.speed < 1);
        const p = truthAt(r, a.t);
        const atCp = checkpoints.some((c) => haversine([p.lat, p.lng], [c.lat, c.lng]) <= 230);
        ok = still && !atCp;
        break;
      }
      case "OFFLINE": ok = r.phone.offlineLog.some((o) => o.from <= a.t - 45000 && (o.to ?? Infinity) >= a.t - 5000); break;
      case "GAP": {
        // Someone really is well ahead (the leader, or the front rider when the leader is offline).
        const me = truthAt(r, a.t);
        ok = a.data?.behindSweepMeters != null || ctx.riders.some((o) => o !== r && truthAt(o, a.t).along - me.along > 1200);
        break;
      }
      case "LOW_BATTERY": ok = true; break;
      default: ok = null;
    }
    judged.push({ ...a, ok });
  }

  // Truth episodes that deserve an alert: was one raised (and how fast)?
  const missed = [];
  const latency = [];
  // An episode the phone spent mostly without signal can't raise a live alert (the dead-zone
  // upload carries the track, not alerts): not counted as missed.
  const offlineShare = (e) => {
    let off = 0;
    for (const o of r.phone.offlineLog) off += Math.max(0, Math.min(e.to, o.to ?? Infinity) - Math.max(e.from, o.from));
    return off / Math.max(1, e.to - e.from);
  };
  const check = (type, eps, slackS) => {
    for (const e of eps.filter((x) => offlineShare(x) < 0.5)) {
      const hit = alerts.find((a) => a.userId === r.userId && a.type === type && a.t >= e.from && a.t <= e.to + slackS * 1000);
      if (hit) latency.push({ type, s: (hit.t - e.from) / 1000 });
      else missed.push({ type, at: new Date(e.from).toISOString().slice(11, 19), lastsS: (e.to - e.from) / 1000 });
    }
  };
  check("OFF_ROUTE", episodes(r, (x) => x.off > 350, 20), 90);
  check("WRONG_DIRECTION", episodes(r, (x) => x.phase === "backtrack", 60), 60);

  // Arrival.
  const srvArr = mine.flatMap((x) => (x.events || []).filter((e) => e.type === "arrived").map(() => x.t))[0] ?? null;
  const navArr = r.phone.navLog.find((n) => n.arrived)?.t ?? null;
  const arrival = {
    truth: arriveT,
    serverLagS: srvArr && arriveT ? (srvArr - arriveT) / 1000 : null,
    phoneLagS: navArr && arriveT ? (navArr - arriveT) / 1000 : null,
    serverFalse: srvArr != null && truthAt(r, srvArr).along < total - 400,
    phoneFalse: navArr != null && truthAt(r, navArr).along < total - 400,
  };

  // Checkpoint visits.
  const visits = mine.flatMap((x) => (x.events || []).filter((e) => e.type === "checkpoint").map((e) => ({ t: x.t, id: e.checkpointId })));
  const cps = checkpoints.map((c) => {
    const closest = Math.min(...r.truth.map((x) => haversine([x.lat, x.lng], [c.lat, c.lng])));
    const v = visits.find((x) => x.id === c.id);
    return { name: c.name, closest: Math.round(closest), visited: !!v, ok: v ? closest <= 230 : closest > 170 };
  });

  // ETA: predicted arrival vs real arrival, by how far out the prediction was made (server, as
  // the captain sees it, and the rider's own phone). Made while riding, not during a halt.
  const bucket = () => ({ "60+ min": [], "30-60 min": [], "10-30 min": [], "<10 min": [] });
  const eta = bucket();
  const phoneEta = bucket();
  const etaDrive = bucket(); // against the riding time only: breaks still ahead (tea, fuel) taken out
  // Breaks: halts of more than 2 min on the way (not waiting at the start or parked at the end).
  const breaks = [];
  let halt = null;
  for (const x of r.truth) {
    const still = x.speed < 0.3 && x.phase !== "waiting" && x.phase !== "arrived";
    if (still) halt ??= x.t;
    else if (halt != null) {
      if (x.t - halt > 120) breaks.push({ from: r.t0 + halt * 1000, to: r.t0 + x.t * 1000 });
      halt = null;
    }
  }
  const breakAhead = (t) => breaks.reduce((a, b) => a + Math.max(0, Math.min(b.to, arriveT) - Math.max(b.from, t)), 0);
  const judge = (into, t, seconds, drive = false) => {
    if (!arriveT || seconds == null || t >= arriveT || truthAt(r, t).phase !== "riding") return;
    const arrive = drive ? arriveT - breakAhead(t) : arriveT;
    const remaining = (arrive - t) / 60000;
    const err = (t + seconds * 1000 - arrive) / 60000;
    const k = remaining > 60 ? "60+ min" : remaining > 30 ? "30-60 min" : remaining > 10 ? "10-30 min" : "<10 min";
    into[k].push({ err, rel: Math.abs(err) / remaining });
  };
  for (const x of live) judge(eta, x.t, x.member.etaSeconds);
  for (const x of live) judge(etaDrive, x.t, x.member.etaSeconds, true);
  for (const n of r.phone.navLog) judge(phoneEta, n.t, n.eta);

  // Spoken turn cues vs OSRM's maneuvers (the rider rides the planned route, except incidents).
  const cues = r.phone.cues.filter((c) => c.kind === "turn-ahead" || c.kind === "turn-now");
  const matched = new Set();
  let good = 0;
  // When the rider really got to each maneuver (truth), to time the cues against.
  const reachT = (m) => {
    const x = r.truth.find((x) => x.along >= m.along);
    return x ? r.t0 + x.t * 1000 : null;
  };
  const lead = { now: [], ahead: [] };
  const timing = { nowLate: [], nowEarly: [], aheadLate: [] };
  const nowHeard = new Set();
  // The nearest maneuver to a spoken one (in a town two can be 30 m apart).
  const nearest = (along, side) =>
    mans
      .filter((m) => Math.abs(m.along - along) <= 45 && (m.side === side || !["left", "right"].includes(m.side) || !side))
      .sort((a, b) => Math.abs(a.along - along) - Math.abs(b.along - along))[0];
  for (const c of cues) {
    const m = nearest(c.along, c.side);
    // "Turn right now, then keep left": the second maneuver was announced too.
    const then = c.then && nearest(c.then.along, c.then.side);
    if (then) {
      matched.add(then);
      if (c.kind === "turn-now") nowHeard.add(then);
    }
    if (!m) continue;
    good += 1;
    matched.add(m);
    const at = reachT(m);
    if (at == null) continue;
    const s = (at - c.t) / 1000; // seconds between the cue and the rider reaching the turn
    if (c.kind === "turn-now") {
      nowHeard.add(m);
      lead.now.push(s);
      if (s < 2) timing.nowLate.push({ at: m.along, s, kmh: c.kmh });
      if (s > 15) timing.nowEarly.push({ at: m.along, s, kmh: c.kmh });
    } else {
      lead.ahead.push(s);
      if (s < 8) timing.aheadLate.push({ at: m.along, s, kmh: c.kmh });
    }
  }
  // Setting off ("Head south-west on …, then turn left") covers a maneuver in the first few
  // metres (the start pin at a junction) and the turn it mentions.
  for (const c of r.phone.cues.filter((c) => c.kind === "start")) {
    for (const m of mans) if (m.along <= 20) matched.add(m);
    const then = c.then && nearest(c.then.along, c.then.side);
    if (then) matched.add(then);
  }
  // Maneuvers the rider rode through with the app running (not while it was killed / offline-dead).
  const running = (t) => r.phone.navLog.some((n) => Math.abs(n.t - t) <= 15000);
  const reached = mans.filter((m) => {
    const at = reachT(m);
    return at != null && running(at) && r.truth.some((x) => x.along >= m.along + 20);
  });

  return {
    name: r.name,
    progress: { server: { p50: pct(progErr, 50), p95: pct(progErr, 95), max: pct(progErr, 100), n: progErr.length }, phone: { p50: pct(navErr, 50), p95: pct(navErr, 95), max: pct(navErr, 100), n: navErr.length } },
    phoneFalseOffRouteS: navOffFalse.length,
    alerts: judged,
    missed,
    latency,
    arrival,
    checkpoints: cps,
    eta: etaStats(eta),
    etaDrive: etaStats(etaDrive),
    phoneEta: etaStats(phoneEta),
    cues: {
      spoken: cues.length,
      matched: good,
      maneuvers: reached.length,
      heard: [...matched].filter((m) => reached.includes(m)).length,
      heardNow: [...nowHeard].filter((m) => reached.includes(m)).length,
      lead: { now: { p10: pct(lead.now, 10), p50: pct(lead.now, 50), p90: pct(lead.now, 90) }, ahead: { p10: pct(lead.ahead, 10), p50: pct(lead.ahead, 50) } },
      timing,
      unheard: reached.filter((m) => !matched.has(m)).map((m) => ({ along: Math.round(m.along), type: m.type, modifier: m.modifier, name: m.name })),
      list: r.phone.cues.filter((c) => c.kind !== "off-route" && c.kind !== "back-on-route"),
    },
    phone: { sent: r.phone.sent, lost: r.phone.lost, flushOk: r.phone.flushOk || 0, flushFail: r.phone.flushFail || 0, flushErrors: [...(r.phone.flushErrors || [])] },
  };
}
