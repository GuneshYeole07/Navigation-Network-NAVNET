import { useMemo, useRef } from "react";
import { bearing, cardinal, cumulative, detectTurns, haversine, pointAlong, project } from "../utils/geo";
import { etaFrom, learnPace, maneuversFromSteps, newPace, plannedTimeline } from "../utils/guidance";
import { trustedHeading } from "../utils/gpsFilter";

const OFF_ROUTE_M = 120;
const ARRIVE_M = 150;
const PACE_ON_ROUTE_M = 100; // pace (ETA) is learnt only while clearly riding the planned road
const PASSED_M = 5; // a turn this close behind the rider's position is done (GPS is a few metres off)
const START_TURN_M = 20; // a maneuver this close to the start is part of setting off
const START_CUE_M = 100; // "Head south-west on …" while the rider is still within this of the start

/** Route maths, prepared once per trip route. */
export function prepareRoute(trip) {
  const line = trip?.routeGeometry;
  if (!line?.length) return null;
  const cum = cumulative(line);
  const checkpoints = (trip.checkpoints || []).map((c) => ({
    ...c,
    along: c.along ?? project([c.lat, c.lng], line, cum).along,
  }));
  const total = cum[cum.length - 1];
  // The routing engine's maneuvers when the trip has them (real junctions, road names,
  // roundabout exits); otherwise guessed from the shape of the route.
  const steps = (trip.routeSteps || []).map((s) => ({ ...s, along: s.along ?? cum[s.index] ?? 0 }));
  const turns = steps.length ? maneuversFromSteps(steps, cum) : detectTurns(line, cum);
  // Setting off, Google-style: "Head south-west on Laxmi Road". When the start pin is at a
  // junction, the turn a few metres in is part of setting off: the heading and the road are
  // the ones after it.
  const first = turns[0] && turns[0].along <= START_TURN_M ? turns[0] : null;
  const from = first ? first.along : 0;
  const name = steps.filter((s) => s.along <= from + 1).pop()?.name || null;
  const start = total > from + 10 ? { heading: cardinal(bearing(pointAlong(line, from, cum), pointAlong(line, Math.min(total, from + 50), cum))), name } : null;
  return { line, cum, total, turns: first ? turns.slice(1) : turns, start, checkpoints, timeline: plannedTimeline(steps, total, trip.routeDuration) };
}

/**
 * Navigation for one GPS fix. `state` carries the rider's progress from fix to fix (pass the
 * same object each time). `known` is the server's last word on this rider ({ progress,
 * arrived }): it puts them back on the right leg of a loop when the app is reopened mid-ride.
 */
export function navStep(route, trip, fix, state, known = {}) {
  if (state.route !== route) Object.assign(state, { route, last: null, furthest: 0, pace: newPace(), arrived: false });
  const p = [fix.lat, fix.lng];
  const at = fix.timestamp ?? Date.now();
  const prev = state.last ?? (known.progress > 0 ? { along: known.progress, at: null } : null);
  const plannedKmh = trip.routeDuration > 0 ? (trip.routeDistance / trip.routeDuration) * 3.6 : 40;
  // Where the road goes past the same place twice (out-and-back, a loop ending at the start, a
  // hairpin's two legs): carry on from where the rider was, no faster than ~180 km/h, about as
  // far as their speed takes them, in the direction they're heading. A first fix starts the ride.
  const dt = prev?.at != null ? (at - prev.at) / 1000 : 0;
  const heading = trustedHeading(fix);
  const reach = dt > 0 ? Math.max(100, dt * 50) : Infinity;
  const expect = prev ? prev.along + Math.min(reach, dt * Math.max((fix.speed || 0) / 3.6, plannedKmh / 7.2)) : 0;
  const prefer = prev ? { from: prev.along, reach, expect, heading } : { first: true, heading };
  let proj = project(p, route.line, route.cum, prev ? { min: prev.along - 2000, max: prev.along + 8000 } : null, prefer);
  if (proj.distance > OFF_ROUTE_M) {
    const global = project(p, route.line, route.cum, null, prefer);
    if (global.distance < proj.distance) proj = global;
  }
  const offRoute = proj.distance > OFF_ROUTE_M;
  const near = proj.distance <= PACE_ON_ROUTE_M;
  if (near && prev?.near && dt > 0) learnPace(state.pace, route.timeline, prev.along, proj.along, dt);
  if (!offRoute) {
    state.last = { along: proj.along, at, near };
    state.furthest = Math.max(state.furthest, proj.along);
  }
  const progress = proj.along;

  // The end of the road or the organiser's pin, whichever is nearer — as the server counts it
  // (a fort or a viewpoint can be pinned hundreds of metres up a footpath from the car park).
  const pin = trip.destination ?? { lat: trip.destLat, lng: trip.destLng };
  const toPin = Number.isFinite(pin.lat) && Number.isFinite(pin.lng) ? haversine(p, [pin.lat, pin.lng]) : Infinity;
  const toDest = Math.min(haversine(p, route.line[route.line.length - 1]), toPin);
  // On a loop ride the destination is also the start: arriving needs half the route ridden.
  // Near the end, the last turns still count: in a town the destination can be 150 m away
  // as the crow flies yet two turns down the road, so "arrived" waits until they're taken
  // (or the rider stops right there). The server's word (reopening the app at the end) too.
  const ridden = Math.max(state.furthest, progress, known.progress || 0);
  const turnsLeft = !offRoute && route.turns.some((t) => t.along > progress + PASSED_M && t.along < route.total - 10);
  const atEnd = toDest <= ARRIVE_M && ridden >= route.total / 2;
  state.arrived ||= (atEnd && (!turnsLeft || toDest <= 40)) || (!!known.arrived && !turnsLeft);
  const arrived = state.arrived;
  const remaining = arrived ? 0 : Math.max(0, route.total - progress);

  // The planned time for the road still ahead, at the rider's pace so far (not their speed this
  // second: a red light or an open highway would swing it by hours).
  const etaSeconds = arrived ? 0 : etaFrom(route.timeline, progress, state.pace);

  const turnAt = route.turns.findIndex((t) => t.along > progress + PASSED_M);
  const nextTurn = turnAt >= 0 ? route.turns[turnAt] : null;
  const thenTurn = turnAt >= 0 ? route.turns[turnAt + 1] || null : null;
  const nextCheckpoint = route.checkpoints.find((c) => c.along > progress - 50) || null;

  return {
    progress,
    remaining,
    percent: route.total ? Math.min(100, (progress / route.total) * 100) : 0,
    offRoute,
    offRouteBy: Math.round(proj.distance),
    arrived,
    etaSeconds,
    eta: new Date(Date.now() + etaSeconds * 1000),
    start: !arrived && !offRoute && progress <= START_CUE_M ? route.start : null,
    nextTurn: nextTurn ? { ...nextTurn, distance: nextTurn.along - progress } : null,
    thenTurn: thenTurn ? { ...thenTurn, distance: thenTurn.along - progress } : null,
    nextCheckpoint: nextCheckpoint ? { ...nextCheckpoint, distance: Math.max(0, nextCheckpoint.along - progress) } : null,
    total: route.total,
  };
}

/**
 * The rider's own navigation, computed on the device from the trip's route geometry.
 * Needs only GPS — no network — so it keeps working in dead zones.
 * Returns progress, remaining distance, ETA, next turn, next checkpoint and off-route state.
 * `me` (optional) is this rider as the server last reported them.
 */
export function useRideNav(trip, fix, me = null) {
  const route = useMemo(() => prepareRoute(trip), [trip?.routeGeometry, trip?.checkpoints, trip?.routeSteps]); // eslint-disable-line react-hooks/exhaustive-deps
  const state = useRef({});
  const knownProgress = me?.progress ?? null;
  const knownArrived = !!me?.arrivedAt;

  return useMemo(
    () => (route && fix ? navStep(route, trip, fix, state.current, { progress: knownProgress, arrived: knownArrived }) : null),
    [route, fix, trip?.routeDuration, trip?.routeDistance, knownProgress, knownArrived], // eslint-disable-line react-hooks/exhaustive-deps
  );
}
