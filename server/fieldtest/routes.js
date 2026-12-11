/**
 * Real-road test routes around Pune, fetched once from the same routing servers the app uses
 * (routing.service.js → FOSSGIS OSRM) and cached in fieldtest/cache/. OSRM's own turn-by-turn
 * steps for the same trip are kept as ground truth for the app's spoken turn cues.
 *
 *   node fieldtest/routes.js             # fetch whatever isn't cached yet
 *   node fieldtest/routes.js --refresh   # fetch everything again
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

process.env.GEO_USER_AGENT ||= "NavNet-fieldtest/1.0"; // generic: no personal details to outside servers
const { getRoute } = await import("../src/services/routing.service.js");
const { env } = await import("../src/config/env.js");

const here = path.dirname(fileURLToPath(import.meta.url));
export const CACHE = path.join(here, "cache");

const P = {
  shaniwarWada: [18.5195, 73.8553],
  sinhagad: [18.3664, 73.7559],
  hinjewadi: [18.5913, 73.7389],
  lonavala: [18.7546, 73.4062],
  deccan: [18.5167, 73.8411],
  lavasa: [18.4097, 73.5067],
  khadakwasla: [18.4418, 73.7700],
  swargate: [18.5018, 73.8636],
  mahabaleshwar: [17.9237, 73.6586],
  koregaonPark: [18.5362, 73.894],
  puneStation: [18.5289, 73.8744],
  mulshi: [18.5236, 73.511],
  tamhini: [18.4486, 73.4286],
};

/** kind: one-way | loop (ends where it starts) | out-and-back (same road home). */
export const SCENARIOS = [
  { id: "sinhagad", name: "Shaniwar Wada → Sinhagad (city + ghat hairpins)", kind: "one-way", profile: "driving", vehicle: "BIKE", stops: [P.shaniwarWada, P.sinhagad] },
  { id: "expressway", name: "Hinjewadi → Lonavala (Mumbai–Pune Expressway)", kind: "one-way", profile: "driving", vehicle: "CAR", stops: [P.hinjewadi, P.lonavala] },
  { id: "mahabaleshwar", name: "Swargate → Mahabaleshwar (NH48 + ghat, 120 km)", kind: "one-way", profile: "driving", vehicle: "BIKE", stops: [P.swargate, P.mahabaleshwar] },
  { id: "lavasa", name: "Deccan → Lavasa → Deccan (out and back)", kind: "out-and-back", profile: "driving", vehicle: "BIKE", stops: [P.deccan, P.lavasa, P.deccan] },
  { id: "khadakwasla-loop", name: "Shaniwar Wada → Khadakwasla → Sinhagad → Shaniwar Wada (loop)", kind: "loop", profile: "driving", vehicle: "BIKE", stops: [P.shaniwarWada, P.khadakwasla, P.sinhagad, P.shaniwarWada] },
  { id: "tamhini", name: "Deccan → Mulshi → Tamhini Ghat (forest curves)", kind: "one-way", profile: "driving", vehicle: "BIKE", stops: [P.deccan, P.mulshi, P.tamhini] },
  { id: "city-grid", name: "Deccan → Koregaon Park (city turns)", kind: "one-way", profile: "driving", vehicle: "CAR", stops: [P.deccan, P.koregaonPark] },
  { id: "cycle", name: "Deccan → Khadakwasla by bicycle", kind: "one-way", profile: "cycling", vehicle: "BICYCLE", stops: [P.deccan, P.khadakwasla] },
  { id: "walk", name: "Shaniwar Wada → Pune Station on foot", kind: "one-way", profile: "walking", vehicle: "WALKING", stops: [P.shaniwarWada, P.puneStation] },
];

const FOSSGIS = { driving: "car", cycling: "bike", walking: "foot" };

/** OSRM's own maneuvers for the same trip: where a navigation app should speak. */
async function fetchSteps(stops, profile) {
  const coords = stops.map(([lat, lng]) => `${lng},${lat}`).join(";");
  const url = `${env.fossgisRoutingUrl}/routed-${FOSSGIS[profile]}/route/v1/driving/${coords}?overview=false&steps=true`;
  const res = await fetch(url, { headers: { "User-Agent": env.geoUserAgent } });
  const data = await res.json();
  if (data.code !== "Ok") throw new Error(`steps: ${data.code}`);
  return data.routes[0].legs.flatMap((leg) =>
    leg.steps.map((s) => ({
      type: s.maneuver.type,
      modifier: s.maneuver.modifier ?? null,
      location: [s.maneuver.location[1], s.maneuver.location[0]],
      name: s.name || s.ref || "",
      exit: s.maneuver.exit ?? null,
      distance: s.distance,
    })),
  );
}

export function loadRoute(id) {
  return JSON.parse(fs.readFileSync(path.join(CACHE, `${id}.json`), "utf8"));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const refresh = process.argv.includes("--refresh"); // fetch again (e.g. after the app stores more of the route)
  fs.mkdirSync(CACHE, { recursive: true });
  for (const sc of SCENARIOS) {
    const file = path.join(CACHE, `${sc.id}.json`);
    if (fs.existsSync(file) && !refresh) continue;
    const route = await getRoute(sc.stops, sc.profile); // exactly what the app would store
    if (route.provider !== "osrm") throw new Error(`${sc.id}: got ${route.provider} (${route.reason || "?"})`);
    const steps = await fetchSteps(sc.stops, sc.profile);
    let same = "";
    if (fs.existsSync(file)) {
      const old = JSON.parse(fs.readFileSync(file, "utf8")).route.geometry;
      same = JSON.stringify(old) === JSON.stringify(route.geometry) ? "  (same road as before)" : `  (road changed: ${old.length} → ${route.geometry.length} points)`;
    }
    fs.writeFileSync(file, JSON.stringify({ ...sc, route, steps }));
    console.log(`${sc.id.padEnd(18)} ${(route.distance / 1000).toFixed(1).padStart(6)} km  ${route.geometry.length} points  ${steps.length} OSRM steps, ${route.steps?.length ?? 0} stored${same}`);
    await new Promise((r) => setTimeout(r, 1500)); // be gentle with the volunteer-run servers
  }
}
