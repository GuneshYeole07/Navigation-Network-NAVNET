/**
 * Live convoy state.
 *
 * Hot path (every GPS ping) runs fully in memory: project onto the route, derive speed,
 * progress, ETA, arrival and checkpoint visits, evaluate monitoring rules. Postgres is
 * written on a throttle (PING_PERSIST_SECONDS) so a 50-rider convoy pinging every 3 s
 * doesn't hammer the database. State is rebuilt from Postgres on demand after a restart.
 *
 * Scaling past one Node process: swap this Map for Redis and add the Socket.IO Redis
 * adapter — see docs/ARCHITECTURE.md.
 */
import { prisma } from "../database/prisma.js";
import { env } from "../config/env.js";
import { cumulativeDistances, detectTurns, haversine, projectOnLine } from "../utils/geo.js";
import { etaFrom, isManeuver, learnPace, newPace, placeSteps, plannedTimeline, sideOf } from "../utils/guidance.js";
import { ApiError } from "../utils/ApiError.js";
import { WRONG_WAY_ON_ROUTE_M, evaluateLocation, raiseAlert } from "./monitoring.service.js";
import { riderArrived } from "./webhook.service.js";
import { emitToTrip, emitToTripAdmins, emitToUser } from "../socket/emitter.js";

const cfg = env.monitoring;
const contexts = new Map(); // tripId -> ctx
const loading = new Map(); // tripId -> Promise<ctx>
const online = new Map(); // `${tripId}:${userId}` -> open socket count

// ─────────────────────────── Context lifecycle ───────────────────────────

function memberFromDb(m, visitedIds) {
  const lat = m.lastLat;
  const lng = m.lastLng;
  return {
    userId: m.userId,
    name: m.user.name,
    vehicleNumber: m.vehicleNumber || m.user.vehicleNumber || null,
    joinedAt: m.joinedAt.getTime(),
    lat,
    lng,
    speed: m.lastSpeed ?? 0,
    heading: m.lastHeading ?? null,
    battery: m.battery ?? null,
    accuracy: null,
    lastSeenAt: m.lastSeenAt ? m.lastSeenAt.getTime() : null,
    lastFixAt: m.lastSeenAt ? m.lastSeenAt.getTime() : null, // when the newest GPS fix was taken (phone clock)
    rejectRun: [], // fixes refused as impossible jumps, to recover if they keep agreeing
    progress: m.progressMeters,
    maxProgress: m.maxProgressMeters,
    distanceFromRoute: 0,
    arrivedAt: m.arrivedAt ? m.arrivedAt.getTime() : null,
    visited: new Set(visitedIds),
    speedEma: m.lastSpeed ?? 0,
    anchor: lat != null ? [lat, lng] : null,
    stationarySince: null,
    offRouteStreak: 0,
    overSince: null, // first fix of a run above the speed limit
    gapAlert: null, // { at, meters } when told they'd fallen behind the group
    pace: newPace(), // how their riding compares with the planned time (ETA)
    ready: !!m.readyAt,
    checklist: m.checklist || {},
    history: [], // [{ t, p }] recent progress samples for wrong-direction detection
    recentMax: m.progressMeters,
    flags: { lowBattery: false, offline: false },
    lastPersistAt: 0,
  };
}

async function buildContext(tripId) {
  const trip = await prisma.trip.findUnique({
    where: { id: tripId },
    include: {
      admin: { select: { id: true, name: true, phone: true } },
      checkpoints: { orderBy: { order: "asc" } },
      waypoints: { orderBy: { order: "asc" } },
      members: {
        where: { status: "ACTIVE" },
        include: { user: { select: { id: true, name: true, vehicleNumber: true } } },
      },
    },
  });
  if (!trip) throw ApiError.notFound("Trip not found");

  const line = trip.routeGeometry;
  const cum = cumulativeDistances(line);
  const total = cum[cum.length - 1] || trip.routeDistance;
  const checkpoints = trip.checkpoints.map((c) => {
    const proj = projectOnLine([c.lat, c.lng], line, cum);
    return { ...c, along: proj.along, offset: proj.distance };
  });

  const visits = await prisma.checkpointVisit.findMany({
    where: { tripId },
    select: { userId: true, checkpointId: true },
  });
  const visitedBy = new Map();
  for (const v of visits) {
    if (!visitedBy.has(v.userId)) visitedBy.set(v.userId, []);
    visitedBy.get(v.userId).push(v.checkpointId);
  }

  const members = new Map();
  for (const m of trip.members) members.set(m.userId, memberFromDb(m, visitedBy.get(m.userId) || []));

  const { members: _m, checkpoints: _c, ...tripFields } = trip;
  // The routing engine's steps: real junctions for "everyone has taken the turn", and the
  // planned time along the road for ETAs. Older trips (and straight-line routes) have none:
  // junctions are then guessed from the shape of the route.
  const steps = placeSteps(trip.routeSteps, cum);
  const turns = steps.length
    ? steps.filter(isManeuver).map((s) => ({ along: s.along, side: sideOf(s.modifier), type: s.type, modifier: s.modifier ?? null, name: s.name ?? null }))
    : detectTurns(line, cum).filter((t) => t.type !== "slight");
  const minProgress = Math.min(...[...members.values()].filter((m) => m.lat != null).map((m) => m.progress), Infinity);
  const turnPtr = turns.findIndex((t) => t.along > (Number.isFinite(minProgress) ? minProgress : 0));
  return {
    trip: tripFields,
    line,
    cum,
    total,
    checkpoints,
    members,
    steps,
    timeline: plannedTimeline(steps, total, trip.routeDuration),
    turns,
    turnPtr: turnPtr === -1 ? turns.length : turnPtr,
    gapAlerted: false,
    touchedAt: Date.now(),
  };
}

export async function getContext(tripId) {
  const ctx = contexts.get(tripId);
  if (ctx) {
    ctx.touchedAt = Date.now();
    return ctx;
  }
  if (!loading.has(tripId)) {
    loading.set(
      tripId,
      buildContext(tripId)
        .then((c) => {
          contexts.set(tripId, c);
          return c;
        })
        .finally(() => loading.delete(tripId)),
    );
  }
  return loading.get(tripId);
}

/** Captain = the trip admin or the group leader: the people who run the ride. */
export const isCaptain = (ctx, userId) => userId === ctx.trip.adminId || userId === ctx.trip.leaderId;

/** Send an event to everyone running the ride (admin sockets + the leader's phone). */
export function emitToCaptains(ctx, event, data) {
  emitToTripAdmins(ctx.trip.id, event, data);
  if (ctx.trip.leaderId && ctx.trip.leaderId !== ctx.trip.adminId) emitToUser(ctx.trip.leaderId, event, data);
}

export const CHECKLIST_ITEMS = ["fuel", "documents", "helmet", "tyres", "powerbank", "offlinemap", "emergency"];

/** Drop cached state so the next access reloads from Postgres (after structural edits). */
export function invalidate(tripId) {
  contexts.delete(tripId);
}

/** Patch scalar trip fields (status, leader…) in the cache without a reload. */
export function patchTrip(tripId, fields) {
  const ctx = contexts.get(tripId);
  if (ctx) Object.assign(ctx.trip, fields);
}

export async function addMember(tripId, userId) {
  const ctx = contexts.get(tripId);
  if (!ctx) return; // will be loaded with the member next time
  const m = await prisma.tripMember.findUnique({
    where: { tripId_userId: { tripId, userId } },
    include: { user: { select: { id: true, name: true, vehicleNumber: true } } },
  });
  if (m) ctx.members.set(userId, memberFromDb(m, []));
}

export function dropMember(tripId, userId) {
  contexts.get(tripId)?.members.delete(userId);
}

export function clearAll() {
  contexts.clear();
  online.clear();
}

// ─────────────────────────── Presence ───────────────────────────

const key = (tripId, userId) => `${tripId}:${userId}`;
export const isOnline = (tripId, userId) => (online.get(key(tripId, userId)) || 0) > 0;

export function markOnline(tripId, userId) {
  online.set(key(tripId, userId), (online.get(key(tripId, userId)) || 0) + 1);
}

/** @returns true when this was the user's last socket for the trip */
export function markOffline(tripId, userId) {
  const n = (online.get(key(tripId, userId)) || 1) - 1;
  if (n <= 0) {
    online.delete(key(tripId, userId));
    return true;
  }
  online.set(key(tripId, userId), n);
  return false;
}

// ─────────────────────────── Derived views ───────────────────────────

/** Metres to the destination: the end of the routed road or the admin's pin, whichever is nearer. */
export function distanceToDestination(ctx, pos) {
  const end = ctx.line?.[ctx.line.length - 1];
  const pin = haversine(pos, [ctx.trip.destLat, ctx.trip.destLng]);
  return end ? Math.min(pin, haversine(pos, end)) : pin;
}

function plannedSpeedKmh(ctx) {
  const { routeDistance, routeDuration } = ctx.trip;
  return routeDuration > 0 ? (routeDistance / routeDuration) * 3.6 : 40;
}

export function memberStatus(ctx, m, now = Date.now()) {
  if (m.arrivedAt) return "ARRIVED";
  if (
    !isOnline(ctx.trip.id, m.userId) ||
    !m.lastSeenAt ||
    now - m.lastSeenAt > cfg.offlineSeconds * 1000
  ) {
    return "OFFLINE";
  }
  return m.speed >= 2 ? "MOVING" : "STOPPED";
}

function nextCheckpoint(ctx, m) {
  return ctx.checkpoints.find((c) => !m.visited.has(c.id) && c.along >= m.progress - 50) || null;
}

export function serializeMember(ctx, m, now = Date.now()) {
  const leader = ctx.trip.leaderId ? ctx.members.get(ctx.trip.leaderId) : null;
  const remaining = m.arrivedAt ? 0 : Math.max(0, ctx.total - m.progress);
  // The planned time for the road still ahead, at this rider's pace so far (not their speed
  // this second: a red light or an open highway would swing it by hours).
  const etaSeconds = etaFrom(ctx.timeline, m.progress, m.pace);
  const next = nextCheckpoint(ctx, m);
  const hasPos = m.lat != null && m.lng != null;

  return {
    userId: m.userId,
    name: m.name,
    vehicleNumber: m.vehicleNumber,
    isLeader: ctx.trip.leaderId === m.userId,
    lat: m.lat,
    lng: m.lng,
    speed: Math.round(m.speed * 10) / 10,
    heading: m.heading,
    battery: m.battery,
    lastSeenAt: m.lastSeenAt,
    lastFixAt: m.lastFixAt ?? m.lastSeenAt,
    accuracy: m.accuracy ?? null,
    status: memberStatus(ctx, m, now),
    online: isOnline(ctx.trip.id, m.userId),
    progress: Math.round(m.progress),
    progressPercent: ctx.total ? Math.min(100, Math.round((m.progress / ctx.total) * 1000) / 10) : 0,
    distanceRemaining: Math.round(remaining),
    distanceFromRoute: Math.round(m.distanceFromRoute || 0),
    etaSeconds: m.arrivedAt || !hasPos ? null : Math.round(etaSeconds),
    eta: m.arrivedAt || !hasPos ? null : new Date(now + etaSeconds * 1000).toISOString(),
    distanceFromLeader:
      leader && hasPos && leader.lat != null && leader !== m
        ? Math.round(haversine([m.lat, m.lng], [leader.lat, leader.lng]))
        : leader === m
          ? 0
          : null,
    arrivedAt: m.arrivedAt,
    checkpointsVisited: [...m.visited],
    nextCheckpointId: next?.id ?? null,
    isSweep: ctx.trip.sweepId === m.userId,
    isAdmin: ctx.trip.adminId === m.userId,
    ready: !!m.ready,
    checklist: m.checklist || {},
    checklistDone: CHECKLIST_ITEMS.filter((k) => m.checklist?.[k]).length,
    checklistTotal: CHECKLIST_ITEMS.length,
    // Roll call at the start, headcount at a group stop
    atStart: hasPos && haversine([m.lat, m.lng], [ctx.trip.startLat, ctx.trip.startLng]) <= 300,
    atMeet:
      hasPos && ctx.trip.meetLat != null ? haversine([m.lat, m.lng], [ctx.trip.meetLat, ctx.trip.meetLng]) <= 200 : false,
    distanceToMeet:
      hasPos && ctx.trip.meetLat != null ? Math.round(haversine([m.lat, m.lng], [ctx.trip.meetLat, ctx.trip.meetLng])) : null,
  };
}

export function convoyStats(ctx, now = Date.now()) {
  const all = [...ctx.members.values()].map((m) => serializeMember(ctx, m, now));
  const arrived = all.filter((m) => m.status === "ARRIVED");
  const offline = all.filter((m) => m.status === "OFFLINE");
  const active = all.filter((m) => m.status === "MOVING" || m.status === "STOPPED");
  const positioned = active.filter((m) => m.lat != null);
  const moving = active.filter((m) => m.status === "MOVING");

  const progresses = positioned.map((m) => m.progress);
  const byspeed = [...moving].sort((a, b) => a.speed - b.speed);
  const pending = all.filter((m) => m.status !== "ARRIVED" && m.lat != null);

  return {
    totalMembers: all.length,
    activeMembers: active.length,
    offlineMembers: offline.length,
    arrivedMembers: arrived.length,
    movingMembers: moving.length,
    convoyLength: progresses.length > 1 ? Math.round(Math.max(...progresses) - Math.min(...progresses)) : 0,
    slowest: byspeed[0] ? { userId: byspeed[0].userId, name: byspeed[0].name, speed: byspeed[0].speed } : null,
    fastest: byspeed.length
      ? { userId: byspeed.at(-1).userId, name: byspeed.at(-1).name, speed: byspeed.at(-1).speed }
      : null,
    averageSpeed: moving.length
      ? Math.round((moving.reduce((s, m) => s + m.speed, 0) / moving.length) * 10) / 10
      : 0,
    // Distance until the *last* member arrives — what an admin actually cares about.
    distanceRemaining: pending.length ? Math.max(...pending.map((m) => m.distanceRemaining)) : 0,
    routeDistance: Math.round(ctx.total),
    generatedAt: now,
  };
}

export function tripView(ctx) {
  const t = ctx.trip;
  return {
    id: t.id,
    name: t.name,
    description: t.description,
    imageUrl: t.imageUrl,
    groupCode: t.groupCode,
    status: t.status,
    vehicleType: t.vehicleType,
    speedLimitKmh: t.speedLimitKmh,
    maxMembers: t.maxMembers,
    departureTime: t.departureTime,
    expectedArrival: t.expectedArrival,
    startedAt: t.startedAt,
    endedAt: t.endedAt,
    adminId: t.adminId,
    adminName: t.admin?.name,
    adminPhone: t.admin?.phone ?? null, // riders can call / SMS the organiser from SOS
    leaderId: t.leaderId,
    sweepId: t.sweepId ?? null,
    gapAlertMeters: t.gapAlertMeters,
    meet: t.meetLat != null ? { lat: t.meetLat, lng: t.meetLng, name: t.meetName, setAt: t.meetSetAt } : null,
    departAt: t.departAt ?? null,
    start: { name: t.startName, lat: t.startLat, lng: t.startLng },
    destination: { name: t.destName, lat: t.destLat, lng: t.destLng },
    waypoints: t.waypoints?.map(({ name, lat, lng, order }) => ({ name, lat, lng, order })) ?? [],
    routeGeometry: ctx.line,
    routeDistance: Math.round(ctx.total),
    routeDuration: t.routeDuration,
    routeProvider: t.routeProvider,
    // Turn-by-turn steps placed on the route (`along` metres): spoken cues + ETA on the phone.
    routeSteps: ctx.steps.map(({ index: _i, along, ...s }) => ({ ...s, along: Math.round(along * 10) / 10 })),
    checkpoints: ctx.checkpoints.map((c) => ({
      id: c.id,
      name: c.name,
      category: c.category,
      lat: c.lat,
      lng: c.lng,
      eta: c.eta,
      order: c.order,
      along: Math.round(c.along),
    })),
  };
}

export async function snapshot(tripId) {
  const ctx = await getContext(tripId);
  const now = Date.now();
  return {
    trip: tripView(ctx),
    members: [...ctx.members.values()].map((m) => serializeMember(ctx, m, now)),
    stats: convoyStats(ctx, now),
  };
}

// ─────────────────────────── Hot path: a GPS ping ───────────────────────────

function pingRow(tripId, userId, p, speed, fixAt) {
  return {
    tripId,
    userId,
    lat: p.lat,
    lng: p.lng,
    speed,
    heading: p.heading ?? null,
    accuracy: p.accuracy ?? null,
    battery: p.battery ?? null,
    recordedAt: new Date(fixAt),
  };
}

/**
 * Positions a phone recorded while it had no signal, uploaded in one go when it's back.
 * All of them are stored (thinned to one per 5 s) so the track has no gap; the newest one
 * then updates the rider's live position, progress, checkpoints passed and arrival.
 */
export async function processBatch(tripId, userId, points) {
  const ctx = await getContext(tripId);
  const m = ctx.members.get(userId);
  if (!m) throw ApiError.forbidden("You are not an active member of this trip");
  const now = Date.now();
  const sorted = points
    .map((p) => ({ ...p, fixAt: fixTime(p.recordedAt, now) }))
    .filter((p) => (p.accuracy ?? 0) <= 100)
    .sort((a, b) => a.fixAt - b.fixAt);
  const keep = [];
  for (const p of sorted) if (!keep.length || p.fixAt - keep[keep.length - 1].fixAt >= 5000) keep.push(p);
  // Always keep the newest fix: it's where the rider is now.
  const last = sorted[sorted.length - 1];
  if (last && keep[keep.length - 1] !== last) keep.push(last);
  if (keep.length) {
    await prisma.locationPing.createMany({ data: keep.map((p) => pingRow(tripId, userId, p, p.speed ?? null, p.fixAt)) });
  }
  const newest = keep[keep.length - 1];
  let result = null;
  if (newest && (!m.lastFixAt || newest.fixAt > m.lastFixAt)) {
    // Follow the rider through the dead zone point by point (5 s apart), so a road that passes
    // the same place twice (out-and-back, a loop, a hairpin) is followed pass by pass, as ridden.
    let via = m.lat != null ? { along: m.progress, at: m.lastFixAt } : null;
    for (const q of keep) {
      if (q === newest || (m.lastFixAt && q.fixAt <= m.lastFixAt)) continue;
      const proj = matchFix(ctx, [q.lat, q.lng], via, { fixAt: q.fixAt, speedKmh: q.speed, heading: q.heading });
      if (proj.distance <= cfg.offRouteMeters) via = { along: proj.along, at: q.fixAt };
    }
    // Already stored above, but the rider's state (progress, arrival, checkpoints passed in
    // the dead zone) is saved now: the phone may go quiet right after, e.g. arrived and closed.
    result = await processLocation(tripId, userId, newest, { stored: true, via });
  }
  return { stored: keep.length, received: points.length, live: result };
}

/**
 * Hand the position to the Python safety monitor (crash / unusual movement / weak GPS) via
 * Postgres NOTIFY: no extra service to run, and a slow or stopped monitor never slows riding.
 */
function notifySafety(ctx, m, { speed, fixAt, heading, accuracy }) {
  const here = [m.lat, m.lng];
  const t = ctx.trip;
  // Stopping near the destination, a checkpoint or the group's meet point is normal.
  const places = [[t.destLat, t.destLng], [t.startLat, t.startLng], ctx.line[0], ctx.line[ctx.line.length - 1], ...ctx.checkpoints.map((c) => [c.lat, c.lng])];
  if (t.meetLat != null && t.meetLng != null) places.push([t.meetLat, t.meetLng]);
  const nearPlace = places.some((p) => p[0] != null && haversine(here, p) <= 300);
  const msg = JSON.stringify({
    tripId: t.id,
    userId: m.userId,
    name: m.name,
    t: fixAt,
    lat: m.lat,
    lng: m.lng,
    speed: Math.round(speed * 10) / 10,
    heading,
    accuracy,
    offRoute: Math.round(m.distanceFromRoute || 0),
    nearPlace,
  });
  prisma.$executeRaw`SELECT pg_notify('navnet_ping', ${msg})`.catch(() => {});
}

/**
 * Where on the route a fix is. `ref` ({ along, at }) is where the rider last was on it, or null
 * for their first fix. Where the road passes the same place more than once (an out-and-back, a
 * loop ride ending at the start, a hairpin's two legs), the pass that fits best: no further
 * ahead than ~180 km/h allows, about as far as their speed takes them, the way they're heading.
 */
function matchFix(ctx, pos, ref, { fixAt, speedKmh, heading }) {
  const moving = speedKmh >= 8 && Number.isFinite(heading) ? heading : null;
  if (!ref) return projectOnLine(pos, ctx.line, ctx.cum, null, { first: true, heading: moving });
  const dt = ref.at != null && fixAt > ref.at ? (fixAt - ref.at) / 1000 : null;
  const reach = dt != null ? Math.max(100, dt * 50) : Infinity;
  const pace = Math.max((speedKmh || 0) / 3.6, plannedSpeedKmh(ctx) / 7.2);
  const prefer = { from: ref.along, reach, expect: ref.along + Math.min(reach, (dt ?? 0) * pace), heading: moving };
  const near = projectOnLine(pos, ctx.line, ctx.cum, { min: ref.along - 3000, max: ref.along + Math.max(15000, reach) }, prefer);
  if (near.distance <= cfg.offRouteMeters) return near;
  const global = projectOnLine(pos, ctx.line, ctx.cum, null, prefer);
  return global.distance < near.distance ? global : near;
}

/** When the fix was taken (phone clock), kept within sane bounds of the server clock. */
export function fixTime(recordedAt, now = Date.now()) {
  const t = recordedAt == null ? now : new Date(recordedAt).getTime();
  if (!Number.isFinite(t)) return now;
  return Math.min(now + 60_000, Math.max(now - 6 * 3600_000, t));
}

const MAX_PLAUSIBLE_KMH = 300;
const PACE_ON_ROUTE_M = 100; // pace is learnt only while clearly riding the planned road

/**
 * `stored`: the fix is already saved as a LocationPing (uploaded in a dead-zone batch), so it
 * isn't inserted again, but the rider's state is saved at once instead of on the throttle.
 */
export async function processLocation(tripId, userId, p, { stored = false, via = null } = {}) {
  const ctx = await getContext(tripId);
  const { trip } = ctx;
  if (trip.status === "COMPLETED" || trip.status === "CANCELLED") {
    throw ApiError.badRequest("This trip has ended");
  }
  const m = ctx.members.get(userId);
  if (!m) throw ApiError.forbidden("You are not an active member of this trip");

  const now = Date.now();
  const fixAt = fixTime(p.recordedAt, now);
  const pos = [p.lat, p.lng];

  // Older than what we already show (arrived late / out of order): keep it for the track,
  // but don't move the rider backwards on everyone's map.
  if (m.lastFixAt && fixAt < m.lastFixAt - 1000) {
    if (!stored) await prisma.locationPing.create({ data: pingRow(tripId, userId, p, p.speed ?? null, fixAt) });
    return { member: serializeMember(ctx, m, now), events: [], alerts: [], ctx, ignored: "out-of-order" };
  }

  // Impossible jump (> 300 km/h since the last fix): a GPS glitch, not the rider. Phones
  // running the app already filter these; this protects against older apps and spoofing.
  // If several "jumps" agree with each other, the rider really is there: accept.
  // Only real GPS fixes (accuracy > 0) are checked; simulators and tests send none or 0,
  // matching the phone-side filter, which also trusts accuracy 0.
  const dtFix = m.lastFixAt ? (fixAt - m.lastFixAt) / 1000 : null;
  if (p.accuracy > 0 && m.lat != null && dtFix != null && dtFix > 0 && dtFix < 120) {
    // Allow for the fix's own uncertainty before calling it impossible.
    const moved = Math.max(0, haversine([m.lat, m.lng], pos) - 2 * p.accuracy);
    const kmh = (moved / dtFix) * 3.6;
    if (kmh > MAX_PLAUSIBLE_KMH) {
      m.rejectRun.push(pos);
      const agree = m.rejectRun.length >= 3 && haversine(m.rejectRun[m.rejectRun.length - 3], pos) < 2000;
      if (!agree) return { member: serializeMember(ctx, m, now), events: [], alerts: [], ctx, ignored: "impossible-jump" };
    }
  }
  m.rejectRun = [];

  // Speed: trust the device's GNSS speed; otherwise derive from displacement between fixes.
  let speed = p.speed;
  if (speed == null) {
    if (m.lat != null && dtFix != null && dtFix > 0) {
      // Fixes closer than 2 s apart turn GPS jitter into absurd speeds; keep the last value.
      speed = dtFix >= 2 ? (haversine([m.lat, m.lng], pos) / dtFix) * 3.6 : m.speed;
    } else speed = 0;
  }
  speed = Math.min(Math.max(speed, 0), 400);

  // Progress along the route, carrying on from where the rider was (or, after a dead zone,
  // from where the uploaded track left them: `via`). Their very first fix starts the ride.
  const hadPos = m.lat != null;
  const prevProgress = m.progress;
  const ref = via ?? (hadPos ? { along: m.progress, at: m.lastFixAt } : null);
  const proj = matchFix(ctx, pos, ref, { fixAt, speedKmh: speed, heading: p.heading });
  // Pace against the plan (ETA), from riding on the route only.
  if (hadPos && m.distanceFromRoute <= PACE_ON_ROUTE_M && proj.distance <= PACE_ON_ROUTE_M) {
    learnPace(m.pace, ctx.timeline, prevProgress, proj.along, dtFix);
  }

  // Stationary tracking (anchor resets once the member moves > 30 m)
  if (!m.anchor || haversine(m.anchor, pos) > 30) {
    m.anchor = pos;
    m.stationarySince = null;
  } else if (m.stationarySince == null) {
    m.stationarySince = now;
  }

  Object.assign(m, {
    lat: p.lat,
    lng: p.lng,
    speed,
    heading: p.heading ?? m.heading,
    battery: p.battery ?? m.battery,
    accuracy: p.accuracy ?? null,
    lastSeenAt: now,
    lastFixAt: fixAt,
    distanceFromRoute: proj.distance,
    progress: proj.along,
    maxProgress: Math.max(m.maxProgress, proj.along),
    speedEma: m.speedEma * 0.7 + speed * 0.3,
  });
  m.flags.offline = false;

  // Sliding 2-minute window: "wrong way" means backtracking *recently*, not ever being
  // behind your all-time furthest point (e.g. after turning back to help someone). Only fixes
  // on the planned road count (see WRONG_WAY_ON_ROUTE_M).
  if (m.distanceFromRoute <= WRONG_WAY_ON_ROUTE_M) m.history.push({ t: now, p: m.progress });
  while (m.history.length && now - m.history[0].t > 120000) m.history.shift();
  m.recentMax = m.history.length ? Math.max(...m.history.map((h) => h.p)) : m.progress;

  const events = [];

  // Arrival: at the end of the road, or at the destination pin (a fort, a viewpoint, a resort
  // can be pinned hundreds of metres from where the road ends). On a loop ride the destination
  // is also the start: it only counts once the rider has ridden at least half the route.
  if (!m.arrivedAt && m.maxProgress >= ctx.total / 2 && distanceToDestination(ctx, pos) <= cfg.arrivalMeters) {
    m.arrivedAt = now;
    m.progress = ctx.total;
    m.maxProgress = ctx.total;
    events.push({ type: "arrived", userId, name: m.name });
    riderArrived(tripId, userId);
  }

  // Checkpoints
  const newVisits = [];
  for (const c of ctx.checkpoints) {
    if (m.visited.has(c.id)) continue;
    const near = haversine(pos, [c.lat, c.lng]) <= cfg.checkpointMeters;
    // Sparse pings at highway speed can jump right over the radius: also count an
    // on-route checkpoint as visited when the member's progress crossed it.
    const passed =
      hadPos &&
      c.offset <= cfg.checkpointMeters &&
      proj.distance <= cfg.offRouteMeters &&
      c.along > prevProgress &&
      c.along <= m.progress;
    if (near || passed) {
      m.visited.add(c.id);
      newVisits.push(c);
      events.push({ type: "checkpoint", userId, name: m.name, checkpointId: c.id, checkpointName: c.name });
    }
  }

  // Persist on a throttle (or immediately for meaningful events and dead-zone uploads)
  if (stored || events.length || now - m.lastPersistAt >= cfg.pingPersistSeconds * 1000) {
    m.lastPersistAt = now;
    await prisma.$transaction([
      ...(stored ? [] : [prisma.locationPing.create({ data: pingRow(tripId, userId, p, speed, fixAt) })]),
      prisma.tripMember.update({
        where: { tripId_userId: { tripId, userId } },
        data: {
          lastLat: p.lat,
          lastLng: p.lng,
          lastSpeed: speed,
          lastHeading: p.heading ?? null,
          battery: m.battery,
          lastSeenAt: new Date(now),
          progressMeters: m.progress,
          maxProgressMeters: m.maxProgress,
          arrivedAt: m.arrivedAt ? new Date(m.arrivedAt) : null,
        },
      }),
      ...(newVisits.length
        ? [
            prisma.checkpointVisit.createMany({
              data: newVisits.map((c) => ({ tripId, userId, checkpointId: c.id })),
              skipDuplicates: true,
            }),
          ]
        : []),
    ]);
  }

  if (env.safetyMonitor) notifySafety(ctx, m, { speed, fixAt, heading: p.heading ?? null, accuracy: p.accuracy ?? null });

  const specs = evaluateLocation(trip, m);
  const alerts = [];
  for (const spec of specs) {
    const a = await raiseAlert(tripId, spec, m, { captainId: trip.leaderId, adminId: trip.adminId });
    if (a) alerts.push(a);
  }

  return { member: serializeMember(ctx, m, now), events, alerts, ctx };
}

// ─────────────────────────── Background sweeper ───────────────────────────

let sweepTimer = null;

export async function sweep(now = Date.now()) {
  for (const [tripId, ctx] of contexts) {
    // Evict idle trips (no one connected for 30 min) to bound memory.
    const anyoneOnline = [...ctx.members.keys(), ctx.trip.adminId].some((u) => isOnline(tripId, u));
    if (!anyoneOnline && now - ctx.touchedAt > 30 * 60 * 1000) {
      contexts.delete(tripId);
      continue;
    }
    if (!["PLANNED", "ACTIVE", "PAUSED"].includes(ctx.trip.status)) continue;

    // Individual rider alerts only while the convoy is actually moving.
    for (const m of ctx.trip.status === "ACTIVE" ? ctx.members.values() : []) {
      if (m.arrivedAt || m.lastSeenAt == null) continue;

      if (now - m.lastSeenAt > cfg.offlineSeconds * 1000 && !m.flags.offline) {
        m.flags.offline = true;
        await raiseAlert(
          tripId,
          {
            type: "OFFLINE",
            message: `${m.name} lost connection (last seen ${Math.round((now - m.lastSeenAt) / 1000)} s ago)`,
            data: { lastSeenAt: m.lastSeenAt },
          },
          m,
        );
      }

      if (
        m.stationarySince &&
        now - m.stationarySince > cfg.stationaryMinutes * 60 * 1000 &&
        isOnline(tripId, m.userId)
      ) {
        // Waiting at a planned checkpoint or the captain's meet pin is expected, not an alert.
        const atCheckpoint =
          ctx.checkpoints.some((c) => m.lat != null && haversine([m.lat, m.lng], [c.lat, c.lng]) <= cfg.checkpointMeters) ||
          (ctx.trip.meetLat != null && m.lat != null && haversine([m.lat, m.lng], [ctx.trip.meetLat, ctx.trip.meetLng]) <= 250);
        if (!atCheckpoint) {
          const secs = Math.round((now - m.stationarySince) / 1000);
          const label = secs >= 60 ? `${Math.round(secs / 60)} min` : `${secs} s`;
          await raiseAlert(
            tripId,
            {
              type: "STATIONARY",
              message: `${m.name} has been stationary for ${label}`,
              data: { seconds: secs },
            },
            m,
          );
        }
      }
    }

    await groupSafety(ctx, now);

    // Periodic refresh so statuses (e.g. MOVING → OFFLINE) update without new pings.
    const members = [...ctx.members.values()].map((m) => serializeMember(ctx, m, now));
    emitToTrip(tripId, "members:update", members);
    emitToTripAdmins(tripId, "convoy:stats", convoyStats(ctx, now));
  }
}

const GAP_REMIND_MS = 15 * 60 * 1000; // still as far behind this long after the alert: remind

/**
 * Where a rider most likely is along the route now: their last progress, carried forward at
 * their last speed for up to a minute since that fix arrived (moving riders on the route only).
 */
function progressNow(ctx, m, now) {
  if (!(m.speed >= 5) || m.distanceFromRoute > cfg.offRouteMeters || m.lastSeenAt == null) return m.progress;
  const secs = Math.min(60, Math.max(0, (now - m.lastSeenAt) / 1000));
  return Math.min(ctx.total, m.progress + (m.speed / 3.6) * secs);
}

/**
 * Group-safety checks that only make sense for the convoy as a whole:
 *  • gap alerts — a rider has fallen too far behind the leader
 *  • "behind the sweep" — someone is behind the tail rider (nobody is watching them)
 *  • "everyone has taken the turn" — the last rider has passed a junction
 *  • stop housekeeping — clear the meet pin a few minutes after the countdown ends
 */
export async function groupSafety(ctx, now = Date.now()) {
  const { trip } = ctx;
  const riders = [...ctx.members.values()].filter(
    (m) => m.lat != null && !m.arrivedAt && isOnline(trip.id, m.userId) && now - (m.lastSeenAt || 0) < cfg.offlineSeconds * 1000,
  );
  const captain = { captainId: trip.leaderId, adminId: trip.adminId };

  if (trip.status === "ACTIVE" && riders.length > 1) {
    // Compare everyone as of now: a phone on battery saver reports every 15–30 s, and at 60 km/h
    // its last position is up to 500 m behind where it really is.
    const estimated = new Map(riders.map((m) => [m, progressNow(ctx, m, now)]));
    const leader = trip.leaderId ? ctx.members.get(trip.leaderId) : null;
    const ref = leader && riders.includes(leader) ? estimated.get(leader) : Math.max(...estimated.values());
    const limit = trip.gapAlertMeters || 1500;
    let maxGap = 0;
    for (const m of riders) {
      if (m.userId === trip.leaderId) continue;
      const gap = ref - estimated.get(m);
      maxGap = Math.max(maxGap, gap);
      if (gap < limit / 2) m.gapAlert = null; // caught up: falling behind again is news again
      // Once per falling-behind, not every few minutes while a slower rider stays behind
      // (the field test's 3.5 h ride raised ~40 per rider): again only if the gap has grown a
      // lot, or they're still as far behind 15 minutes on.
      const last = m.gapAlert;
      const news =
        !last || gap >= last.meters + Math.max(1000, last.meters / 2) || (now - last.at >= GAP_REMIND_MS && gap >= last.meters - 250);
      if (gap > limit && news) {
        const km = (gap / 1000).toFixed(1);
        const sent = await raiseAlert(
          trip.id,
          {
            type: "GAP",
            message: `${m.name} is ${km} km behind the group`,
            notice: `You're falling behind — the group is ${km} km ahead. Catch up safely or tap "Need a stop".`,
            data: { gapMeters: Math.round(gap) },
          },
          m,
          captain,
        );
        if (sent) m.gapAlert = { at: now, meters: gap };
        ctx.gapAlerted = true;
      }
    }
    if (ctx.gapAlerted && maxGap < limit / 2) {
      ctx.gapAlerted = false;
      emitToCaptains(ctx, "group:together", { tripId: trip.id, spreadMeters: Math.round(maxGap) });
    }

    // Nobody should ride behind the sweep.
    const sweep = trip.sweepId ? ctx.members.get(trip.sweepId) : null;
    if (sweep && riders.includes(sweep)) {
      for (const m of riders) {
        const behind = estimated.get(sweep) - estimated.get(m);
        if (m === sweep || behind < 300) continue;
        await raiseAlert(
          trip.id,
          { type: "GAP", key: "sweep", message: `${m.name} is behind the sweep (${sweep.name})`, data: { behindSweepMeters: Math.round(behind) } },
          m,
          captain,
        );
      }
    }

    // Last rider has passed a junction → the whole group took the turn.
    const tail = Math.min(...riders.map((m) => m.progress));
    while (ctx.turnPtr < ctx.turns.length && ctx.turns[ctx.turnPtr].along < tail - 30) {
      const t = ctx.turns[ctx.turnPtr++];
      emitToCaptains(ctx, "convoy:turn-cleared", {
        tripId: trip.id,
        km: Math.round(t.along / 100) / 10,
        side: t.side,
        bySweep: !!sweep,
      });
    }
  }

  // Housekeeping: a stop ends a few minutes after its departure countdown.
  if (trip.departAt && now > new Date(trip.departAt).getTime() + 5 * 60 * 1000) {
    const data = { meetLat: null, meetLng: null, meetName: null, meetSetAt: null, departAt: null };
    await prisma.trip.update({ where: { id: trip.id }, data });
    Object.assign(trip, data);
    emitToTrip(trip.id, "trip:meet", { tripId: trip.id, meet: null });
    emitToTrip(trip.id, "trip:depart", { tripId: trip.id, departAt: null });
  }
}

/** Trips with riders on the road right now (kept in memory while live). */
export const hasActiveTrips = () => [...contexts.values()].some((c) => c.trip.status === "ACTIVE");

export function startSweeper() {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    sweep().catch((e) => console.error("[sweeper]", e));
  }, cfg.sweepIntervalSeconds * 1000);
  sweepTimer.unref?.();
}

export function stopSweeper() {
  clearInterval(sweepTimer);
  sweepTimer = null;
}
