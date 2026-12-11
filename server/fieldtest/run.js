/**
 * NavNet field test: replays group rides on real roads through the real app code, on a
 * virtual clock (a 3-hour ride runs in seconds), and scores everything against ground truth.
 *
 *   NODE_USE_ENV_PROXY=1 node fieldtest/routes.js   # once: fetch the real routes (OSRM)
 *   node fieldtest/run.js [scenario ...]             # replay, print the scorecard
 *
 * Needs PostgreSQL (FIELD_DATABASE_URL, default postgresql://postgres:postgres@localhost:5432/navnet_field).
 * The database is wiped and migrated on every run.
 */
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
Object.assign(process.env, {
  DATABASE_URL: process.env.FIELD_DATABASE_URL || "postgresql://postgres:postgres@localhost:5432/navnet_field",
  JWT_SECRET: "fieldtest-only-secret-not-for-production",
  ADMIN_SIGNUP_CODE: "FIELD-ADMIN",
  RATE_LIMIT_DISABLED: "1",
  NODE_ENV: "test", // quiet: no request log (only logging and rate limits depend on it)
  GEO_USER_AGENT: "NavNet-fieldtest/1.0",
  ANALYTICS_URL: "",
  N8N_WEBHOOK_URL: "",
  SAFETY_MONITOR: "",
});
execSync("npx prisma migrate deploy", { cwd: path.join(here, ".."), env: process.env, stdio: "pipe" });

// Virtual clock: everything in the server and phone code that asks for the time gets it.
const BASE = Date.UTC(2026, 11, 13, 1, 0, 0); // Sunday 6:30 IST
let VNOW = BASE;
Date.now = () => VNOW;

const request = (await import("supertest")).default;
const { createApp } = await import("../src/app.js");
const live = await import("../src/services/live.service.js");
const { setIo } = await import("../src/socket/emitter.js");
const { resetCooldowns } = await import("../src/services/monitoring.service.js");
const { locationPayloadSchema, locationBatchSchema } = await import("../src/validation/schemas.js");
const { prisma } = await import("../src/database/prisma.js");
const { resetDb } = await import("../tests/helpers.js");
const { SCENARIOS, loadRoute } = await import("./routes.js");
const { Road, ride, rng, offset, PUNE_CENTRE } = await import("./motion.js");
const { phoneFixes } = await import("./gnss.js");
const { Phone } = await import("./phone.js");
const { scoreRider, maneuvers, pct, truthAt } = await import("./score.js");
const { haversine } = await import("../src/utils/geo.js");

// Everything the server pushes to phones/admins, with the (virtual) time it happened.
const pushed = [];
const room = (name) => ({ emit: (event, data) => pushed.push({ t: VNOW, room: name, event, data }), except: () => room(name) });
setIo({ to: room, in: () => ({ socketsLeave: () => {} }) });

/** The socket gateway's location handlers (socket/index.js), minus the socket. */
class ServerLink {
  constructor(tripId) {
    this.tripId = tripId;
    this.lastLoc = new Map();
    this.batchAt = new Map();
    this.batchReply = new Map();
    this.batchRefused = 0;
    this.results = [];
    this.ms = [];
  }
  connect(userId) {
    live.markOnline(this.tripId, userId);
  }
  disconnect(userId) {
    live.markOffline(this.tripId, userId);
  }
  async me(userId) {
    const ctx = await live.getContext(this.tripId);
    const m = ctx.members.get(userId);
    return { progress: m?.progress ?? null, arrived: !!m?.arrivedAt };
  }
  async location(userId, payload) {
    const now = Date.now();
    if (now - (this.lastLoc.get(userId) ?? -1e15) < 1000) return { throttled: true };
    this.lastLoc.set(userId, now);
    const loc = locationPayloadSchema.parse(payload);
    const t0 = performance.now();
    const res = await live.processLocation(this.tripId, userId, loc);
    this.ms.push(performance.now() - t0);
    this.results.push({ t: now, userId, kind: "live", recordedAt: Number(loc.recordedAt ?? now), member: res.member, events: res.events, ignored: res.ignored ?? null });
    return res;
  }
  /** The phone waiting between upload chunks: the next one reaches the server that much later. */
  pause(userId, ms) {
    this.batchReply.set(userId, Math.max(Date.now(), this.batchReply.get(userId) ?? -Infinity) + ms);
  }
  async batch(userId, points) {
    // The phone sends the next chunk as soon as the last one is acknowledged, so it reaches the
    // server one mobile round trip (~150 ms) later. The server refuses an upload within 500 ms
    // of the last one it accepted (socket/index.js), without counting the refused one.
    const at = Math.max(Date.now(), (this.batchReply.get(userId) ?? -Infinity) + 150);
    this.batchReply.set(userId, at);
    if (at - (this.batchAt.get(userId) ?? -Infinity) < 500) {
      this.batchRefused += 1;
      throw new Error("Too many uploads, slow down");
    }
    this.batchAt.set(userId, at);
    const { points: pts } = locationBatchSchema.parse({ points });
    const res = await live.processBatch(this.tripId, userId, pts);
    this.results.push({ t: Date.now(), userId, kind: "batch", n: pts.length, stored: res.stored, member: res.live?.member, events: res.live?.events || [], ignored: res.live?.ignored ?? null, recordedAt: Number(pts[pts.length - 1].recordedAt) });
    return res;
  }
}

const TOWNS = { pune: [PUNE_CENTRE, 7500], lonavala: [[18.7546, 73.4062], 2500], mahabaleshwar: [[17.9237, 73.6586], 2000] };
/** Per route: towns (city GPS), mobile dead zones + tunnels (fractions of the route), speed limit. */
const SETUP = {
  sinhagad: { towns: ["pune"], dead: [[0.8, 0.93]], tunnels: [], limit: 80 },
  expressway: { towns: ["pune", "lonavala"], dead: [[0.62, 0.7]], tunnels: [[0.66, 0.67]], limit: 80, speeder: true },
  mahabaleshwar: { towns: ["pune", "mahabaleshwar"], dead: [[0.55, 0.62], [0.86, 0.95]], tunnels: [[0.12, 0.125]], limit: 80 },
  lavasa: { towns: ["pune"], dead: [[0.3, 0.42], [0.58, 0.7]], tunnels: [], limit: 80 },
  "khadakwasla-loop": { towns: ["pune"], dead: [[0.45, 0.55]], tunnels: [], limit: 80 },
  tamhini: { towns: ["pune"], dead: [[0.7, 0.98]], tunnels: [], limit: 80 },
  "city-grid": { towns: ["pune"], dead: [], tunnels: [], limit: 60 },
  cycle: { towns: ["pune"], dead: [], tunnels: [], limit: 35, riders: 3 },
  walk: { towns: ["pune"], dead: [], tunnels: [], limit: 10, riders: 2 },
};
const RIDERS = [
  { name: "Aarav", quality: 0.9, doppler: true, battery: 92, drain: 9 },
  { name: "Diya", quality: 1.3, doppler: true, battery: 31, drain: 12 },
  { name: "Kabir", quality: 1.7, doppler: false, battery: 80, drain: 10, clockOffsetMs: -45000 },
  { name: "Meera", quality: 1.0, doppler: true, battery: 70, drain: 10, incidents: ["excursion"] },
  { name: "Rohan", quality: 1.1, doppler: true, battery: 65, drain: 10, incidents: ["missedTurn"], killed: true },
  { name: "Sara", quality: 1.0, doppler: true, battery: 88, drain: 9, incidents: ["backtrack"] },
];

const app = createApp();
const api = async (method, url, token, body) => {
  const res = await request(app)[method](url).set(token ? { Authorization: `Bearer ${token}` } : {}).send(body);
  if (res.status >= 400) throw new Error(`${method.toUpperCase()} ${url}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data;
};

export async function runScenario(sc, idx) {
  const setup = SETUP[sc.id];
  const road = new Road(sc.route.geometry);
  const total = road.total;
  const mans = maneuvers(sc.steps, road);
  await resetDb();
  live.clearAll();
  resetCooldowns();
  pushed.length = 0;
  VNOW = BASE;

  // The ride as an admin plans it: the route previewed from OSRM, a tea stop on the road and
  // a viewpoint just off it.
  const admin = await api("post", "/api/auth/register", null, { name: "Captain", email: `cap${idx}@field.dev`, password: "Passw0rd!", role: "ADMIN", adminCode: "FIELD-ADMIN" });
  const tea = road.at(total * 0.45);
  const teaPt = offset(tea, 12, 0);
  const view = offset(road.at(total * 0.75), Math.sin(((road.heading(total * 0.75) - 90) * Math.PI) / 180) * 120, Math.cos(((road.heading(total * 0.75) - 90) * Math.PI) / 180) * 120);
  const nRiders = setup.riders || RIDERS.length;
  const trip = await api("post", "/api/trips", admin.token, {
    name: sc.name.slice(0, 80),
    description: "Field test ride",
    start: { name: "Start", lat: sc.stops[0][0], lng: sc.stops[0][1] },
    destination: { name: "Destination", lat: sc.stops.at(-1)[0], lng: sc.stops.at(-1)[1] },
    waypoints: sc.stops.slice(1, -1).map(([lat, lng], i) => ({ name: `Via ${i + 1}`, lat, lng })),
    checkpoints: [
      { name: "Tea stop", category: "REST", lat: teaPt[0], lng: teaPt[1] },
      { name: "Viewpoint", category: "SCENIC", lat: view[0], lng: view[1] },
    ],
    route: { ...sc.route, provider: "osrm" },
    groupCode: `FIELD-${idx}`,
    groupPassword: "ride123",
    maxMembers: 20,
    vehicleType: sc.vehicle,
    speedLimitKmh: setup.limit,
    departureTime: new Date(BASE + 60000).toISOString(),
    expectedArrival: new Date(BASE + 6 * 3600e3).toISOString(),
  });
  const ctx0 = await live.getContext(trip.id);
  const checkpoints = ctx0.checkpoints;
  const link = new ServerLink(trip.id);

  // Where the GPS is good, bad (city canyons) or so-so (ghat forest), every 100 m.
  const envAt = [];
  for (let s = 0; s <= total + 100; s += 100) {
    const p = road.at(s);
    const city = setup.towns.some((k) => haversine(p, TOWNS[k][0]) < TOWNS[k][1]);
    let k = 0;
    for (let d = -100; d <= 100; d += 25) k += road.curvature(s + d);
    envAt.push(city ? "city" : k / 9 > 0.004 ? "forest" : "open");
  }
  const env = (x) => envAt[Math.max(0, Math.min(envAt.length - 1, Math.round(x.along / 100)))];
  const dead = setup.dead.map(([a, b]) => [a * total, b * total]);
  const tunnels = setup.tunnels.map(([a, b]) => ({ from: a * total, to: b * total }));

  const riders = [];
  for (let k = 0; k < nRiders; k++) {
    const cfg = RIDERS[k];
    const user = await api("post", "/api/auth/register", null, { name: cfg.name, email: `${cfg.name.toLowerCase()}${idx}@field.dev`, password: "Passw0rd!" });
    await api("post", "/api/trips/join", user.token, { groupCode: `FIELD-${idx}`, password: "ride123" });
    const rand = rng(1000 * (idx + 1) + k);
    const incidents = [];
    if (cfg.incidents?.includes("excursion")) incidents.push({ type: "excursion", at: total * 0.3, meters: 350, holdS: 360 });
    if (cfg.incidents?.includes("missedTurn")) {
      const m = mans.find((m) => m.along > total * 0.2 && m.type === "turn" && (m.side === "left" || m.side === "right") && road.straightLeaves(m.along, 280));
      if (m) incidents.push({ type: "missedTurn", at: m.along, meters: 280 });
    }
    if (cfg.incidents?.includes("backtrack")) incidents.push({ type: "backtrack", at: total * 0.55, meters: Math.min(1200, total * 0.2), holdS: 180 });
    const speedScale = setup.speeder && k === 0 ? 1.22 : 1 + (rand() - 0.5) * 0.12;
    const truth = ride(road, { vehicle: sc.vehicle, rand, towns: setup.towns.map((t) => TOWNS[t]), incidents, stops: [{ at: total * 0.45, holdS: 600 }], waitS: 90 + k * 20, speedScale });
    const t0 = BASE;
    const killWin = cfg.killed ? { fromT: Math.round(truth.length * 0.35), toT: Math.round(truth.length * 0.35) + 240 } : null;
    const fixes = phoneFixes(truth, { rand, quality: cfg.quality, env, tunnels, clockOffsetMs: cfg.clockOffsetMs || 0, doppler: cfg.doppler, outlierPerHour: 2, killed: killWin ? [killWin] : [] }).map(({ t, ...f }) => ({ ...f, t, timestamp: t0 + f.timestamp }));
    const r = { ...cfg, userId: user.user.id, truth, fixes, t0, killWin, fixIdx: 0 };
    const truthNow = () => truthAt(r, Date.now());
    r.phone = new Phone({
      name: cfg.name,
      userId: user.user.id,
      tripId: trip.id,
      trip: live.tripView(ctx0), // what the ride screen gets from the server (trip:join snapshot)
      server: link,
      battery: cfg.battery,
      drainPerHour: cfg.drain,
      signal: () => !(killWin && Date.now() >= t0 + killWin.fromT * 1000 && Date.now() < t0 + killWin.toT * 1000) && !dead.some(([a, b]) => truthNow().along >= a && truthNow().along <= b),
    });
    riders.push(r);
  }

  // Ride: every virtual second, deliver GPS fixes, run each phone, sweep the server every 15 s.
  const end = Math.max(...riders.map((r) => r.t0 + r.truth.length * 1000)) + 60000;
  let started = false;
  for (VNOW = BASE; VNOW <= end; VNOW += 1000) {
    if (!started && VNOW >= BASE + 60000) {
      await api("patch", `/api/trips/${trip.id}/status`, admin.token, { action: "start" });
      started = true;
    }
    for (const r of riders) {
      // Parked at the destination for a few minutes, the rider closes the app.
      if (!r.closed && VNOW >= r.t0 + r.truth.length * 1000) {
        r.closed = true;
        r.phone.kill();
      }
      if (r.killWin) {
        if (VNOW === r.t0 + r.killWin.fromT * 1000) r.phone.kill();
        if (VNOW === r.t0 + r.killWin.toT * 1000) await r.phone.restart();
      }
      while (r.fixIdx < r.fixes.length && r.t0 + r.fixes[r.fixIdx].t * 1000 <= VNOW) {
        const { t, stale, outlier, ...f } = r.fixes[r.fixIdx++];
        if (!r.phone.dead) await r.phone.gps(f);
      }
      if (!r.phone.dead) await r.phone.step();
    }
    if ((VNOW - BASE) % 15000 === 0) await live.sweep(VNOW);
  }
  await api("patch", `/api/trips/${trip.id}/status`, admin.token, { action: "end" });
  const report = await api("get", `/api/trips/${trip.id}/report`, admin.token);

  const alerts = pushed
    .filter((p) => p.room === `trip:${trip.id}:admin` && (p.event === "alert:new" || p.event === "sos:alert"))
    .map((p) => ({ t: p.t, type: p.data.type, userId: p.data.userId, message: p.data.message, data: p.data.data }));
  const leader = riders[0];
  const scores = riders.map((r) => scoreRider(r, { road, alerts, results: link.results, checkpoints, limitKmh: setup.limit, leader, mans, riders }));
  return { sc, total, riders, scores, alerts, report, ms: link.ms, mans, checkpoints, dead, tunnels, link, road };
}

// ── Report ──
if (process.argv[1] === fileURLToPath(import.meta.url)) await main();

async function main() {
  const f0 = (x) => (x == null ? "  -" : String(Math.round(x)).padStart(4));
  const want = process.argv.slice(2);
  const results = [];
  let idx = 0;
  for (const meta of SCENARIOS) {
    idx += 1;
    if (want.length && !want.includes(meta.id)) continue;
    const sc = loadRoute(meta.id);
    const t = performance.now();
    const res = await runScenario(sc, idx);
    results.push(res);
    const { scores, total, alerts } = res;
    console.log(`\n━━ ${sc.name}  ·  ${(total / 1000).toFixed(1)} km, ${scores.length} riders, replayed in ${((performance.now() - t) / 1000).toFixed(1)} s`);
    console.log("rider    progress err server p50/p95/max   phone p50/p95/max   arrival lag srv/phone   ETA MAE (bias) min, 60+/30-60/10-30/<10 min out: server | phone");
    const etaCols = (e) => ["60+ min", "30-60 min", "10-30 min", "<10 min"].map((k) => (e[k] ? `${e[k].mae.toFixed(1)}(${e[k].bias >= 0 ? "+" : ""}${e[k].bias.toFixed(0)})`.padStart(9) : "        -")).join("");
    for (const s of scores) {
      console.log(
        `${s.name.padEnd(8)} ${f0(s.progress.server.p50)} ${f0(s.progress.server.p95)} ${f0(s.progress.server.max)} m        ${f0(s.progress.phone.p50)} ${f0(s.progress.phone.p95)} ${f0(s.progress.phone.max)} m      ${s.arrival.serverFalse ? "FALSE" : f0(s.arrival.serverLagS)} s ${s.arrival.phoneFalse ? "FALSE" : f0(s.arrival.phoneLagS)} s     ` +
          `${etaCols(s.eta)} |${etaCols(s.phoneEta)}`,
      );
    }
    const byType = {};
    for (const s of scores) for (const a of s.alerts) (byType[a.type] ??= { ok: 0, bad: 0, unknown: 0 })[a.ok === true ? "ok" : a.ok === false ? "bad" : "unknown"]++;
    console.log("alerts   " + Object.entries(byType).map(([k, v]) => `${k} ${v.ok}✓ ${v.bad}✗`).join(" · "));
    const missed = scores.flatMap((s) => s.missed.map((m) => `${s.name}: ${m.type} at ${m.at} (${m.lastsS}s)`));
    if (missed.length) console.log("missed   " + missed.join(" · "));
    const lat = scores.flatMap((s) => s.latency);
    if (lat.length) console.log("latency  " + lat.map((l) => `${l.type} ${Math.round(l.s)}s`).join(" · "));
    const cps = scores.flatMap((s) => s.checkpoints.filter((c) => !c.ok).map((c) => `${s.name}: ${c.name} ${c.visited ? "visited" : "not visited"} (closest ${c.closest} m)`));
    console.log("checkpts " + (cps.length ? cps.join(" · ") : "all correct"));
    const cue = scores.reduce((a, s) => ({ spoken: a.spoken + s.cues.spoken, matched: a.matched + s.cues.matched, maneuvers: a.maneuvers + s.cues.maneuvers, heard: a.heard + s.cues.heard, heardNow: a.heardNow + s.cues.heardNow }), { spoken: 0, matched: 0, maneuvers: 0, heard: 0, heardNow: 0 });
    console.log(`turns    ${res.mans.length} OSRM maneuvers · cues spoken ${cue.spoken}, ${cue.matched} at a real maneuver (${Math.round((100 * cue.matched) / Math.max(1, cue.spoken))}%) · maneuvers announced ${cue.heard}/${cue.maneuvers} (${Math.round((100 * cue.heard) / Math.max(1, cue.maneuvers))}%), "now" cue for ${cue.heardNow}`);
    const leads = (k) => scores.flatMap((s) => s.cues.list.length && s.cues.lead[k] ? [s.cues.lead[k]] : []);
    const tm = scores.reduce((a, s) => ({ nowLate: a.nowLate + s.cues.timing.nowLate.length, nowEarly: a.nowEarly + s.cues.timing.nowEarly.length, aheadLate: a.aheadLate + s.cues.timing.aheadLate.length }), { nowLate: 0, nowEarly: 0, aheadLate: 0 });
    console.log(`cue time "now" p10/p50/p90 lead ${leads("now").map((l) => `${f0(l.p10)}/${f0(l.p50)}/${f0(l.p90)}`).join(" ")} s · "ahead" p10/p50 ${leads("ahead").map((l) => `${f0(l.p10)}/${f0(l.p50)}`).join(" ")} s · late "now" (<2 s) ${tm.nowLate}, early "now" (>15 s) ${tm.nowEarly}, late "ahead" (<8 s) ${tm.aheadLate}`);
    const unheard = scores.flatMap((s) => s.cues.unheard.map((m) => `${s.name}@${(m.along / 1000).toFixed(1)}km ${m.type}/${m.modifier ?? ""}`));
    if (unheard.length) console.log(`unheard  ${unheard.slice(0, 12).join(" · ")}${unheard.length > 12 ? ` … +${unheard.length - 12}` : ""}`);
    console.log(`phones   ` + scores.map((s) => `${s.name} sent ${s.phone.sent}${s.phone.flushOk + s.phone.flushFail ? `, uploads ${s.phone.flushOk} ok / ${s.phone.flushFail} refused` : ""}${s.phoneFalseOffRouteS ? `, phone "off route" ${s.phoneFalseOffRouteS} fixes while on it` : ""}`).join(" · "));
    if (res.ms.length) console.log(`server   ${res.ms.length} fixes processed, p50 ${pct(res.ms, 50).toFixed(1)} ms, p95 ${pct(res.ms, 95).toFixed(1)} ms`);
  }
  if (results.length > 1) {
    const all = results.flatMap((r) => r.scores);
    const sum = (f) => all.reduce((a, s) => a + f(s), 0);
    // Pooled over every rider and every moment, by how long the ride still had to go.
    const pooled = (key) =>
      ["60+ min", "30-60 min", "10-30 min", "<10 min"]
        .map((b) => {
          let n = 0, ae = 0, e = 0;
          for (const s of all) {
            const x = s[key]?.[b];
            if (!x) continue;
            n += x.n;
            ae += x.mae * x.n;
            e += x.bias * x.n;
          }
          return (n ? `${(ae / n).toFixed(1)} (${e >= 0 ? "+" : ""}${(e / n).toFixed(1)})` : "-").padStart(14);
        })
        .join("");
    const alerts = all.flatMap((s) => s.alerts);
    console.log(`\n━━ All ${results.length} routes, ${all.length} riders`);
    const row = (label, cols) => console.log(label.padEnd(48) + cols);
    row("ETA error, min: mean (bias), by time to go", ["60+", "30-60", "10-30", "<10"].map((b) => b.padStart(14)).join(""));
    row("  server ETA vs real arrival", pooled("eta"));
    row("  server ETA vs riding time (long breaks out)", pooled("etaDrive"));
    row("  phone ETA vs real arrival", pooled("phoneEta"));
    console.log(`turn cues  ${sum((s) => s.cues.spoken)} spoken, ${sum((s) => s.cues.matched)} at a real maneuver · maneuvers announced ${sum((s) => s.cues.heard)}/${sum((s) => s.cues.maneuvers)}, with a "now" cue ${sum((s) => s.cues.heardNow)} · "now" late ${sum((s) => s.cues.timing.nowLate.length)}, early ${sum((s) => s.cues.timing.nowEarly.length)}`);
    console.log(`arrivals   false: server ${sum((s) => (s.arrival.serverFalse ? 1 : 0))}, phone ${sum((s) => (s.arrival.phoneFalse ? 1 : 0))}`);
    console.log(`alerts     ${alerts.filter((a) => a.ok === true).length} right, ${alerts.filter((a) => a.ok === false).length} wrong, ${sum((s) => s.missed.length)} missed`);
  }
  fs.mkdirSync(path.join(here, "results"), { recursive: true });
  fs.writeFileSync(
    path.join(here, "results", "last.json"),
    JSON.stringify(
      results.map((r) => ({
        id: r.sc.id,
        name: r.sc.name,
        total: r.total,
        route: r.sc.route.geometry,
        maneuvers: r.mans.map((m) => ({ ...m })),
        checkpoints: r.checkpoints.map((c) => ({ id: c.id, name: c.name, lat: c.lat, lng: c.lng })),
        alerts: r.alerts,
        scores: r.scores.map((s) => ({ ...s, cues: { ...s.cues, list: s.cues.list.slice(0, 400) } })),
        riders: r.riders.map((x) => ({ name: x.name, truth: x.truth.filter((_, i) => i % 5 === 0).map((p) => [p.lat, p.lng, p.phase]), nav: x.phone.navLog.filter((_, i) => i % 3 === 0).map((n) => [n.lat, n.lng, n.offRoute ? 1 : 0]) })),
        report: r.report,
      })),
    ),
  );
  await prisma.$disconnect();
  process.exit(0);
}
