import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import request from "supertest";
import { io as ioc } from "socket.io-client";
import { createApp } from "../src/app.js";
import { initSocket } from "../src/socket/index.js";
import { prisma } from "../src/database/prisma.js";
import * as live from "../src/services/live.service.js";
import { clearAll, stopSweeper, sweep } from "../src/services/live.service.js";
import { resetCooldowns } from "../src/services/monitoring.service.js";
import { resetDb, tripInput } from "./helpers.js";

let server, io, url, admin, rider, tripId, adminSock, riderSock;
const app = createApp();
const auth = (t) => ({ Authorization: `Bearer ${t}` });
const connect = (token) =>
  new Promise((res, rej) => {
    const s = ioc(url, { auth: { token }, transports: ["websocket"], forceNew: true });
    s.once("connect", () => res(s));
    s.once("connect_error", rej);
  });
const emit = (s, ev, d) => new Promise((r) => s.emit(ev, d, r));
const next = (s, ev) => new Promise((r) => s.once(ev, r));

beforeAll(async () => {
  await resetDb();
  clearAll();
  resetCooldowns();
  server = http.createServer(app);
  io = initSocket(server);
  stopSweeper(); // we drive sweep() manually
  await new Promise((r) => server.listen(0, r));
  url = `http://localhost:${server.address().port}`;

  admin = (await request(app).post("/api/auth/register").send({ name: "Admin", email: "sa@t.dev", password: "Passw0rd", role: "ADMIN", adminCode: "TEST-ADMIN-CODE" })).body.data;
  rider = (await request(app).post("/api/auth/register").send({ name: "Asha", email: "sr@t.dev", password: "Passw0rd" })).body.data;
  tripId = (await request(app).post("/api/trips").set(auth(admin.token)).send(tripInput({ groupCode: "SOCK-RIDE" }))).body.data.id;
  await request(app).post("/api/trips/join").set(auth(rider.token)).send({ groupCode: "SOCK-RIDE", password: "secret1" });
  await request(app).patch(`/api/trips/${tripId}/status`).set(auth(admin.token)).send({ action: "start" });
});

afterAll(async () => {
  adminSock?.close();
  riderSock?.close();
  io.close();
  await new Promise((r) => server.close(r));
  await prisma.$disconnect();
});

describe("real-time convoy", () => {
  it("rejects sockets without a valid token", async () => {
    await expect(connect("garbage")).rejects.toThrow(/unauthorized/);
  });

  it("joins rooms and returns a snapshot", async () => {
    adminSock = await connect(admin.token);
    riderSock = await connect(rider.token);
    const a = await emit(adminSock, "trip:join", { tripId });
    expect(a.ok).toBe(true);
    expect(a.data.role).toBe("ADMIN");
    const r = await emit(riderSock, "trip:join", { tripId });
    expect(r.data.role).toBe("MEMBER");
    expect(r.data.trip.groupCode).toBeUndefined();
  });

  it("broadcasts location with derived progress, ETA and status", async () => {
    const got = next(adminSock, "member:location");
    // A fix taken 15 s ago (GPS time), so the next test can be 10 s of riding later.
    const ack = await emit(riderSock, "location:update", { tripId, lat: 18.5308, lng: 73.8775, speed: 40, battery: 90, recordedAt: Date.now() - 15000 });
    expect(ack.ok).toBe(true);
    const m = await got;
    expect(m.status).toBe("MOVING");
    expect(m.progressPercent).toBeGreaterThan(25);
    expect(m.progressPercent).toBeLessThan(35);
    expect(m.etaSeconds).toBeGreaterThan(0);
    expect(m.isLeader).toBe(true);
  });

  it("raises an overspeed alert to the admin and a notice to the rider", async () => {
    await new Promise((r) => setTimeout(r, 1100)); // per-socket 1 s throttle
    const alert = next(adminSock, "alert:new");
    const notice = next(riderSock, "notification");
    // Two fixes 11 s apart (GPS time) above the limit: held, not a one-fix spike.
    await emit(riderSock, "location:update", { tripId, lat: 18.5308, lng: 73.8835, speed: 95, battery: 90, recordedAt: Date.now() - 11000 });
    await new Promise((r) => setTimeout(r, 1100));
    await emit(riderSock, "location:update", { tripId, lat: 18.5308, lng: 73.8875, speed: 95, battery: 90, recordedAt: Date.now() });
    expect((await alert).type).toBe("OVERSPEED");
    expect((await notice).message).toMatch(/Slow down/);
  });

  it("marks the fuel checkpoint visited when passing through it", async () => {
    await new Promise((r) => setTimeout(r, 1100));
    const visited = next(adminSock, "checkpoint:visited");
    await emit(riderSock, "location:update", { tripId, lat: 18.5308, lng: 73.8985, speed: 40 });
    expect((await visited).checkpointName).toBe("Fuel");
  });

  it("delivers SOS with name, coordinates, speed, battery, type and timestamp", async () => {
    const sos = next(adminSock, "sos:alert");
    const ack = await emit(riderSock, "sos:trigger", {
      tripId, lat: 18.531, lng: 73.9, speed: 0, battery: 42, emergencyType: "MEDICAL",
    });
    expect(ack.ok).toBe(true);
    const a = await sos;
    expect(a.severity).toBe("CRITICAL");
    expect(a.data).toMatchObject({ userName: "Asha", emergencyType: "MEDICAL", battery: 42, lat: 18.531, lng: 73.9 });
    expect(a.data.timestamp).toBeTruthy();

    const acked = next(riderSock, "sos:acknowledged");
    await request(app).patch(`/api/trips/alerts/${a.id}/ack`).set(auth(admin.token));
    expect((await acked).by).toBe("Admin");
  });

  it("sweeper flags a member who goes silent as OFFLINE", async () => {
    const alert = next(adminSock, "alert:new");
    await sweep(Date.now() + 5 * 60 * 1000);
    expect((await alert).type).toBe("OFFLINE");
  });

  it("detects arrival", async () => {
    await new Promise((r) => setTimeout(r, 1100));
    const arrived = next(adminSock, "member:arrived");
    await emit(riderSock, "location:update", { tripId, lat: 18.5308, lng: 73.9474, speed: 10 });
    expect((await arrived).name).toBe("Asha");
  });

  it("group chat over sockets reaches everyone", async () => {
    const got = next(adminSock, "chat:message");
    const ack = await emit(riderSock, "chat:send", { tripId, body: "Made it!" });
    expect(ack.ok).toBe(true);
    expect((await got).body).toBe("Made it!");
  });
});

describe("destination pinned off the road", () => {
  // The road ends at a car park; the fort the organiser pinned is 600 m up a footpath.
  const ctx = { line: [[18.5, 73.8], [18.51, 73.8]], trip: { destLat: 18.5154, destLng: 73.8 } };

  it("counts the end of the road and the pin, whichever is nearer", () => {
    expect(live.distanceToDestination(ctx, [18.51, 73.8])).toBeLessThan(1); // parked at the end of the road
    expect(live.distanceToDestination(ctx, [18.5154, 73.8])).toBeLessThan(1); // walked up to the fort
    expect(live.distanceToDestination(ctx, [18.505, 73.8])).toBeCloseTo(556, -1); // halfway up the road
  });

  it("uses the pin when the trip has no routed road", () => {
    expect(live.distanceToDestination({ trip: ctx.trip }, [18.51, 73.8])).toBeCloseTo(600, -1);
  });
});

describe("wrong-direction window", () => {
  it("flags a rider who reverses along the route", async () => {
    // Fresh rider positioned mid-route, then moved 600 m back toward the start.
    const r2 = (await request(app).post("/api/auth/register").send({ name: "Bharat", email: "b2@t.dev", password: "Passw0rd" })).body.data;
    await request(app).post("/api/trips/join").set(auth(r2.token)).send({ groupCode: "SOCK-RIDE", password: "secret1" });
    const s = await connect(r2.token);
    await emit(s, "trip:join", { tripId });
    await emit(s, "location:update", { tripId, lat: 18.5308, lng: 73.9, speed: 30 });
    await new Promise((r) => setTimeout(r, 1100));
    await emit(s, "location:update", { tripId, lat: 18.5308, lng: 73.906, speed: 30 });
    await new Promise((r) => setTimeout(r, 1100));
    const alert = new Promise((res) => {
      const h = (a) => a.type === "WRONG_DIRECTION" && (adminSock.off("alert:new", h), res(a));
      adminSock.on("alert:new", h);
    });
    await emit(s, "location:update", { tripId, lat: 18.5308, lng: 73.9, speed: 30 });
    expect((await alert).userName).toBe("Bharat");
    s.close();
  });

  it("not for a rider on another road 200 m away riding back (a missed turn, coming back)", async () => {
    // The same moves as above, 200 m north of the route: not on the planned road at all.
    const r3 = (await request(app).post("/api/auth/register").send({ name: "Chetan", email: "wrongway@t.dev", password: "Passw0rd" })).body.data;
    await request(app).post("/api/trips/join").set(auth(r3.token)).send({ groupCode: "SOCK-RIDE", password: "secret1" });
    const s = await connect(r3.token);
    await emit(s, "trip:join", { tripId });
    const wrongWay = [];
    const h = (a) => a.type === "WRONG_DIRECTION" && a.userName === "Chetan" && wrongWay.push(a);
    adminSock.on("alert:new", h);
    await emit(s, "location:update", { tripId, lat: 18.5326, lng: 73.9, speed: 30 });
    await new Promise((r) => setTimeout(r, 1100));
    await emit(s, "location:update", { tripId, lat: 18.5326, lng: 73.906, speed: 30 });
    await new Promise((r) => setTimeout(r, 1100));
    await emit(s, "location:update", { tripId, lat: 18.5326, lng: 73.9, speed: 30 });
    await new Promise((r) => setTimeout(r, 500));
    adminSock.off("alert:new", h);
    expect(wrongWay).toHaveLength(0);
    s.close();
  });
});

describe("reconnect race", () => {
  it("chat and SOS sent before trip:join still go through (auto-join), outsiders still blocked", async () => {
    const s = await connect(rider.token); // fresh socket, never emitted trip:join
    const got = next(adminSock, "chat:message");
    const ack = await emit(s, "chat:send", { tripId, body: "queued while offline" });
    expect(ack.ok).toBe(true);
    expect((await got).body).toBe("queued while offline");
    const sos = next(adminSock, "sos:alert");
    expect((await emit(s, "sos:trigger", { tripId, lat: 18.53, lng: 73.9, emergencyType: "BREAKDOWN" })).ok).toBe(true);
    expect((await sos).data.emergencyType).toBe("BREAKDOWN");
    s.close();

    const outsider = (await request(app).post("/api/auth/register").send({ name: "Outsider", email: "out@t.dev", password: "Passw0rd" })).body.data;
    const o = await connect(outsider.token);
    const denied = await emit(o, "chat:send", { tripId, body: "let me in" });
    expect(denied.ok).toBe(false);
    o.close();
  });
});

describe("tracking accuracy", () => {
  let tripId; // its own trip: the shared one is full
  beforeAll(async () => {
    tripId = (await request(app).post("/api/trips").set(auth(admin.token)).send(tripInput({ groupCode: "ACC-RIDE", maxMembers: 10 }))).body.data.id;
    await request(app).patch(`/api/trips/${tripId}/status`).set(auth(admin.token)).send({ action: "start" });
    await emit(adminSock, "trip:join", { tripId });
  });
  const newRider = async (name, email) => {
    const r = (await request(app).post("/api/auth/register").send({ name, email, password: "Passw0rd" })).body.data;
    await request(app).post("/api/trips/join").set(auth(r.token)).send({ groupCode: "ACC-RIDE", password: "secret1" });
    const s = await connect(r.token);
    await emit(s, "trip:join", { tripId });
    return { r, s };
  };
  const wait = (ms) => new Promise((res) => setTimeout(res, ms));

  it("ignores an impossible GPS jump but accepts the rider once fixes agree", async () => {
    const { s } = await newRider("Chirag", "c3@t.dev");
    const t0 = Date.now();
    expect((await emit(s, "location:update", { tripId, lat: 18.5308, lng: 73.88, accuracy: 8, recordedAt: t0 })).ok).toBe(true);
    await wait(1100);
    // 5 km away 1 s later with "8 m accuracy": a glitch.
    const bad = await emit(s, "location:update", { tripId, lat: 18.5308, lng: 73.928, accuracy: 8, recordedAt: t0 + 1000 });
    expect(bad.data.ignored).toBe("impossible-jump");
    // A fix that's really far off with honest accuracy is fine.
    await wait(1100);
    const ok = await emit(s, "location:update", { tripId, lat: 18.5308, lng: 73.8803, accuracy: 10, recordedAt: t0 + 2000 });
    expect(ok.data.ignored).toBeUndefined();
    s.close();
  });

  it("does not move a rider backwards for a fix that arrives late", async () => {
    const { s } = await newRider("Deepa", "d4@t.dev");
    const t0 = Date.now();
    await emit(s, "location:update", { tripId, lat: 18.5308, lng: 73.89, accuracy: 5, recordedAt: t0 });
    await wait(1100);
    const late = await emit(s, "location:update", { tripId, lat: 18.5308, lng: 73.885, accuracy: 5, recordedAt: t0 - 30_000 });
    expect(late.data.ignored).toBe("out-of-order");
    s.close();
  });

  it("stores a dead-zone batch without gaps and moves the rider to the newest point", async () => {
    const { r, s } = await newRider("Esha", "e5@t.dev");
    const t0 = Date.now() - 120_000;
    // 2 minutes in a tunnel, one fix every 2 s (the server keeps one per 5 s).
    const points = Array.from({ length: 60 }, (_, i) => ({
      lat: 18.5308, lng: 73.885 + i * 0.0002, speed: 30, accuracy: 6, recordedAt: t0 + i * 2000,
    }));
    const moved = next(adminSock, "member:location");
    const ack = await emit(s, "location:batch", { tripId, points: [...points].reverse() });
    expect(ack.ok).toBe(true);
    expect(ack.data.received).toBe(60);
    expect(ack.data.stored).toBe(21); // every 3rd (≥5 s apart) + the newest
    const m = await moved;
    expect(m.lng).toBeCloseTo(73.885 + 59 * 0.0002, 6);
    const rows = await prisma.locationPing.findMany({ where: { tripId, userId: r.user.id }, orderBy: { recordedAt: "asc" } });
    expect(rows.length).toBeGreaterThanOrEqual(20);
    expect(rows[0].recordedAt.getTime()).toBe(t0); // the phone's time, not upload time
    s.close();
  });

  it("saves arrival and checkpoints reached in a dead zone, for the report", async () => {
    const { r, s } = await newRider("Gita", "g7@t.dev");
    const t0 = Date.now() - 700_000;
    // Last live fix before the dead zone, west of the Fuel checkpoint (lng 73.8975).
    expect((await emit(s, "location:update", { tripId, lat: 18.5308, lng: 73.88, speed: 45, accuracy: 6, recordedAt: t0 })).ok).toBe(true);
    // No signal from there to the destination (lng 73.9475): one fix every 5 s at ~45 km/h.
    const points = [];
    for (let i = 1, lng = 73.8806; lng < 73.9475; i++, lng += 0.0006) {
      points.push({ lat: 18.5308, lng, speed: 45, accuracy: 6, recordedAt: t0 + i * 5000 });
    }
    points.push({ lat: 18.5308, lng: 73.9475, speed: 0, accuracy: 6, recordedAt: t0 + (points.length + 1) * 5000 });
    const arrived = next(adminSock, "member:arrived");
    expect((await emit(s, "location:batch", { tripId, points })).ok).toBe(true);
    expect((await arrived).userId).toBe(r.user.id);
    // Saved, not just shown live: the rider may close the app at the destination.
    const member = await prisma.tripMember.findUnique({ where: { tripId_userId: { tripId, userId: r.user.id } } });
    expect(member.arrivedAt).not.toBeNull();
    expect(member.lastLng).toBeCloseTo(73.9475, 4);
    const visits = await prisma.checkpointVisit.findMany({ where: { tripId, userId: r.user.id } });
    expect(visits).toHaveLength(1);
    // The newest fix is stored once (by the batch), not twice.
    expect(await prisma.locationPing.count({ where: { tripId, userId: r.user.id } })).toBe(points.length + 1);
    s.close();
  });

  it("rejects an oversized batch", async () => {
    const { s } = await newRider("Farid", "f6@t.dev");
    const points = Array.from({ length: 501 }, () => ({ lat: 18.53, lng: 73.9 }));
    const ack = await emit(s, "location:batch", { tripId, points });
    expect(ack.ok).toBe(false);
    s.close();
  });
});

describe("loop ride (ends where it starts)", () => {
  let loopId;
  // Out and back on a divided road: the way back runs 20 m north of the way out.
  const out = Array.from({ length: 11 }, (_, i) => [18.5308, 73.8475 + i * 0.005]);
  const back = Array.from({ length: 11 }, (_, i) => [18.53098, 73.8975 - i * 0.005]);
  beforeAll(async () => {
    loopId = (
      await request(app)
        .post("/api/trips")
        .set(auth(admin.token))
        .send(
          tripInput({
            groupCode: "LOOP-RIDE",
            destination: { name: "Back at the start", lat: 18.53098, lng: 73.8475 },
            waypoints: [{ name: "Turnaround", lat: 18.5308, lng: 73.8975 }],
            checkpoints: [],
            route: { geometry: [...out, ...back], distance: 10600, duration: 900, provider: "test" },
          }),
        )
    ).body.data.id;
    await emit(adminSock, "trip:join", { tripId: loopId });
  });

  it("riders waiting at the start haven't arrived; they arrive when they're back", async () => {
    const r = (await request(app).post("/api/auth/register").send({ name: "Hari", email: "h8@t.dev", password: "Passw0rd" })).body.data;
    await request(app).post("/api/trips/join").set(auth(r.token)).send({ groupCode: "LOOP-RIDE", password: "secret1" });
    const s = await connect(r.token);
    await emit(s, "trip:join", { tripId: loopId });
    // Waiting at the start, a few metres nearer the far carriageway (the way back).
    const t0 = Date.now() - 1_000_000;
    const first = await emit(s, "location:update", { tripId: loopId, lat: 18.53095, lng: 73.8476, speed: 0, accuracy: 8, recordedAt: t0 });
    expect(first.ok).toBe(true);
    expect(first.data.member.status).not.toBe("ARRIVED");
    expect(first.data.member.progressPercent).toBeLessThan(5);
    await request(app).patch(`/api/trips/${loopId}/status`).set(auth(admin.token)).send({ action: "start" });
    // The whole loop in a dead zone, uploaded at the end: one fix every 10 s at ~38 km/h.
    const ride = [...out.slice(1), ...back].flatMap((p, i, all) =>
      i === 0 ? [p] : [1, 2, 3, 4, 5].map((k) => [all[i - 1][0] + ((p[0] - all[i - 1][0]) * k) / 5, all[i - 1][1] + ((p[1] - all[i - 1][1]) * k) / 5]),
    );
    const points = ride.map(([lat, lng], i) => ({ lat, lng, speed: 38, accuracy: 6, recordedAt: t0 + (i + 1) * 10_000 }));
    const arrived = next(adminSock, "member:arrived");
    expect((await emit(s, "location:batch", { tripId: loopId, points })).ok).toBe(true);
    expect((await arrived).userId).toBe(r.user.id);
    s.close();
  });

  it("out and back on one road: the way home is progress, not riding backwards", async () => {
    // Same road both ways, so the way back has exactly the way out's geometry.
    const road = Array.from({ length: 11 }, (_, i) => [18.5308, 73.8475 + i * 0.005]);
    const id = (
      await request(app)
        .post("/api/trips")
        .set(auth(admin.token))
        .send(
          tripInput({
            groupCode: "BACK-RIDE",
            destination: { name: "Home", lat: 18.5308, lng: 73.8475 },
            waypoints: [{ name: "Turnaround", lat: 18.5308, lng: 73.8975 }],
            checkpoints: [],
            route: { geometry: [...road, ...road.slice(0, -1).reverse()], distance: 10600, duration: 900, provider: "test" },
          }),
        )
    ).body.data.id;
    const r = (await request(app).post("/api/auth/register").send({ name: "Isha", email: "i9@t.dev", password: "Passw0rd" })).body.data;
    await request(app).post("/api/trips/join").set(auth(r.token)).send({ groupCode: "BACK-RIDE", password: "secret1" });
    await request(app).patch(`/api/trips/${id}/status`).set(auth(admin.token)).send({ action: "start" });
    // ~265 m between fixes at ~40 km/h, out to the turnaround and home again.
    const lngs = [...Array.from({ length: 21 }, (_, i) => 73.8475 + i * 0.0025), ...Array.from({ length: 20 }, (_, i) => 73.895 - i * 0.0025)];
    const t0 = Date.now() - 1_000_000;
    let last = -1;
    const alerts = [];
    for (const [i, lng] of lngs.entries()) {
      const res = await live.processLocation(id, r.user.id, { lat: 18.5308, lng, speed: 40, accuracy: 6, recordedAt: t0 + i * 24_000 });
      alerts.push(...res.alerts.map((a) => a.type));
      if (i < lngs.length - 1) expect(res.member.arrivedAt, `fix ${i}`).toBeNull();
      expect(res.member.progress, `fix ${i}`).toBeGreaterThanOrEqual(last);
      last = res.member.progress;
    }
    expect(alerts).not.toContain("WRONG_DIRECTION");
    const member = await prisma.tripMember.findUnique({ where: { tripId_userId: { tripId: id, userId: r.user.id } } });
    expect(member.arrivedAt).not.toBeNull();
  });
});

describe("safety monitor alerts (internal endpoint)", () => {
  it("needs the shared key", async () => {
    const r = await request(app).post("/api/internal/alerts").send({});
    expect(r.status).toBe(401);
    const w = await request(app).post("/api/internal/alerts").set("X-Analytics-Key", "wrong").send({});
    expect(w.status).toBe(401);
  });

  it("raises a possible-crash alert to the admin, once per cooldown", async () => {
    const got = next(adminSock, "alert:new");
    const body = { tripId, userId: rider.user.id, type: "POSSIBLE_CRASH", message: "Asha stopped suddenly from 48 km/h and hasn't moved for 50 s", data: { fromKmh: 48 } };
    const r = await request(app).post("/api/internal/alerts").set("X-Analytics-Key", "test-analytics-key").send(body);
    expect(r.status).toBe(200);
    expect(r.body.data.raised).toBe(true);
    const a = await got;
    expect(a.type).toBe("POSSIBLE_CRASH");
    expect(a.severity).toBe("CRITICAL");
    expect(a.data.source).toBe("safety-monitor");
    const again = await request(app).post("/api/internal/alerts").set("X-Analytics-Key", "test-analytics-key").send(body);
    expect(again.body.data.raised).toBe(false);
  });

  it("rejects unknown alert types (the monitor can't raise SOS)", async () => {
    const r = await request(app)
      .post("/api/internal/alerts")
      .set("X-Analytics-Key", "test-analytics-key")
      .send({ tripId, userId: rider.user.id, type: "SOS", message: "x" });
    expect(r.status).toBe(400);
  });
});

describe("position stream to the safety monitor", () => {
  it("publishes each processed position on NOTIFY navnet_ping when SAFETY_MONITOR is on", async () => {
    const { env } = await import("../src/config/env.js");
    const pg = (await import("pg")).default;
    const listener = new pg.Client({ connectionString: process.env.DATABASE_URL.split("?")[0] });
    await listener.connect();
    await listener.query("LISTEN navnet_ping");
    const got = new Promise((res) => listener.once("notification", (n) => res(JSON.parse(n.payload))));
    env.safetyMonitor = true;
    try {
      await new Promise((r) => setTimeout(r, 1100));
      // accuracy 0 = simulated fix (skips the impossible-jump guard; the rider was elsewhere a moment ago)
      await emit(riderSock, "location:update", { tripId, lat: 18.5308, lng: 73.94, speed: 33, accuracy: 0, heading: 90 });
      const msg = await got;
      expect(msg).toMatchObject({ tripId, userId: rider.user.id, speed: 33, accuracy: 0, heading: 90 });
      expect(typeof msg.nearPlace).toBe("boolean");
      expect(msg.t).toBeGreaterThan(0);
    } finally {
      env.safetyMonitor = false;
      await listener.end();
    }
  });
});

describe("webhooks for automation (n8n)", () => {
  let hook, got, env;
  const waitFor = async (pred, ms = 4000) => {
    const t = Date.now();
    while (Date.now() - t < ms) {
      const hit = got.find(pred);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("webhook not received");
  };
  beforeAll(async () => {
    got = [];
    hook = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        got.push({ headers: req.headers, body, json: JSON.parse(body) });
        res.end("ok");
      });
    });
    await new Promise((r) => hook.listen(0, r));
    env = (await import("../src/config/env.js")).env;
    env.webhookUrl = `http://127.0.0.1:${hook.address().port}/navnet`;
    env.webhookSecret = "hook-secret";
    await prisma.user.update({ where: { id: rider.user.id }, data: { bloodGroup: "B+", emergencyName: "Mom", emergencyPhone: "+919800000009" } });
  });
  afterAll(async () => {
    env.webhookUrl = "";
    await new Promise((r) => hook.close(r));
  });

  it("sends a signed alert.raised for SOS with the rider's emergency card", async () => {
    await emit(riderSock, "sos:trigger", { tripId, lat: 18.531, lng: 73.9, speed: 0, battery: 40, emergencyType: "ACCIDENT" });
    const h = await waitFor((x) => x.json.event === "alert.raised" && x.json.alert.type === "SOS");
    const { sign } = await import("../src/services/webhook.service.js");
    expect(h.headers["x-navnet-signature"]).toBe(sign(h.body, "hook-secret"));
    expect(h.headers["x-navnet-event"]).toBe("alert.raised");
    expect(h.json.alert.emergency).toBe(true);
    expect(h.json.alert.mapLink).toMatch(/openstreetmap\.org/);
    expect(h.json.rider.emergencyCard).toEqual({ bloodGroup: "B+", contactName: "Mom", contactPhone: "+919800000009" });
    expect(h.json.trip.id).toBe(tripId);
    expect(h.json.captain).toBeTruthy();
  });

  it("routine alerts don't carry the emergency card", async () => {
    await request(app)
      .post("/api/internal/alerts")
      .set("X-Analytics-Key", "test-analytics-key")
      .send({ tripId, userId: rider.user.id, type: "WEAK_GPS", message: "Asha's GPS has been weak" });
    const h = await waitFor((x) => x.json.alert?.type === "WEAK_GPS");
    expect(h.json.alert.emergency).toBe(false);
    expect(h.json.rider.emergencyCard).toBeUndefined();
  });

  it("retries when the automation tool is briefly down", async () => {
    let calls = 0;
    const flaky = http.createServer((req, res) => {
      calls += 1;
      req.resume();
      res.statusCode = calls < 3 ? 503 : 200;
      res.end();
    });
    await new Promise((r) => flaky.listen(0, r));
    const { sendEvent } = await import("../src/services/webhook.service.js");
    const old = env.webhookUrl;
    env.webhookUrl = `http://127.0.0.1:${flaky.address().port}/x`;
    const [ok] = await sendEvent("test.ping", { hello: 1 });
    env.webhookUrl = old;
    await new Promise((r) => flaky.close(r));
    expect(ok).toBe(true);
    expect(calls).toBe(3);
  });

  it("warns at startup about unsigned or plain-http webhooks, without logging the URL", async () => {
    const { webhookWarnings } = await import("../src/services/webhook.service.js");
    expect(webhookWarnings()).toEqual([]); // signed, and not production
    const saved = { webhookSecret: env.webhookSecret, isProd: env.isProd };
    Object.assign(env, { webhookSecret: "", isProd: true });
    const warnings = webhookWarnings();
    Object.assign(env, saved);
    expect(warnings).toHaveLength(2);
    expect(warnings.join(" ")).not.toContain("127.0.0.1"); // n8n URLs hold a token
  });

  it("sends trip.ended with the ride summary", async () => {
    await request(app).patch(`/api/trips/${tripId}/status`).set(auth(admin.token)).send({ action: "end" });
    const h = await waitFor((x) => x.json.event === "trip.ended", 8000);
    expect(h.json.summary).toMatchObject({ riders: expect.any(Number), sosCount: expect.any(Number) });
  });
});
