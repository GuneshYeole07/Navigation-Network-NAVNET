import { useMemo, useRef } from "react";
import { cumulative, detectTurns, haversine, project } from "../utils/geo";

const OFF_ROUTE_M = 120;
const ARRIVE_M = 150;

/** Route maths, prepared once per trip route. */
export function prepareRoute(trip) {
  const line = trip?.routeGeometry;
  if (!line?.length) return null;
  const cum = cumulative(line);
  const checkpoints = (trip.checkpoints || []).map((c) => ({
    ...c,
    along: c.along ?? project([c.lat, c.lng], line, cum).along,
  }));
  return { line, cum, total: cum[cum.length - 1], turns: detectTurns(line, cum), checkpoints };
}

/**
 * Navigation for one GPS fix. `state` carries the rider's progress from fix to fix (pass the
 * same object each time). `known` is the server's last word on this rider ({ progress,
 * arrived }): it puts them back on the right leg of a loop when the app is reopened mid-ride.
 */
export function navStep(route, trip, fix, state, known = {}) {
  if (state.route !== route) Object.assign(state, { route, last: null, furthest: 0 });
  const p = [fix.lat, fix.lng];
  const at = fix.timestamp ?? Date.now();
  const prev = state.last ?? (known.progress > 0 ? { along: known.progress, at: null } : null);
  // Where the road goes past the same place twice (out-and-back, a loop ending at the start),
  // carry on from where the rider was (no faster than ~180 km/h); a first fix starts the ride.
  const dt = prev?.at != null ? (at - prev.at) / 1000 : 0;
  const prefer = prev ? { from: prev.along, reach: dt > 0 ? Math.max(1000, dt * 50) : Infinity } : { first: true };
  let proj = project(p, route.line, route.cum, prev ? { min: prev.along - 2000, max: prev.along + 8000 } : null, prefer);
  if (proj.distance > OFF_ROUTE_M) {
    const global = project(p, route.line, route.cum, null, prefer);
    if (global.distance < proj.distance) proj = global;
  }
  const offRoute = proj.distance > OFF_ROUTE_M;
  if (!offRoute) {
    state.last = { along: proj.along, at };
    state.furthest = Math.max(state.furthest, proj.along);
  }
  const progress = proj.along;

  const dest = route.line[route.line.length - 1];
  const toDest = haversine(p, dest);
  // On a loop ride the destination is also the start: arriving needs half the route ridden.
  const ridden = Math.max(state.furthest, progress, known.progress || 0);
  const arrived = !!known.arrived || (toDest <= ARRIVE_M && ridden >= route.total / 2);
  const remaining = arrived ? 0 : Math.max(0, route.total - progress);

  const plannedKmh = trip.routeDuration > 0 ? (trip.routeDistance / trip.routeDuration) * 3.6 : 40;
  const kmh = fix.speed != null && fix.speed > 5 ? fix.speed : plannedKmh;
  const etaSeconds = arrived ? 0 : remaining / (kmh / 3.6);

  const nextTurn = route.turns.find((t) => t.along > progress + 15) || null;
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
    nextTurn: nextTurn ? { ...nextTurn, distance: nextTurn.along - progress } : null,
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
  const route = useMemo(() => prepareRoute(trip), [trip?.routeGeometry, trip?.checkpoints]); // eslint-disable-line react-hooks/exhaustive-deps
  const state = useRef({});
  const knownProgress = me?.progress ?? null;
  const knownArrived = !!me?.arrivedAt;

  return useMemo(
    () => (route && fix ? navStep(route, trip, fix, state.current, { progress: knownProgress, arrived: knownArrived }) : null),
    [route, fix, trip?.routeDuration, trip?.routeDistance, knownProgress, knownArrived], // eslint-disable-line react-hooks/exhaustive-deps
  );
}
