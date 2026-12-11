/**
 * What a phone's GPS reports for a rider's true track: realistic error, not white noise.
 *
 *  - Slowly drifting error (Gauss-Markov, ~40 s memory), larger in the city (urban canyon)
 *    and under ghat forest than on open road; a little white noise on top.
 *  - City multipath: bursts of 15–45 m error across the street, with an over-confident
 *    accuracy figure (as phones really do).
 *  - Tunnels: no fixes inside; on exit the first fixes are far off and converge in seconds,
 *    and some phones first hand back the stale pre-tunnel position with a fresh timestamp.
 *  - Rare wild fixes (Wi-Fi / cell positioning): hundreds of metres to km off, no speed.
 *  - Doppler speed (accurate), heading only when moving, a phone clock that's off.
 */
import { offset } from "./motion.js";

const DEG = Math.PI / 180;

/**
 * @param truth  output of motion.ride()
 * @param opts   { rand, quality (1 = good phone), env(sample) → "open"|"city"|"forest",
 *                 tunnels: [{ from, to }] along-route metres, clockOffsetMs, doppler (bool),
 *                 everyS (fix interval, 1), outlierPerHour, killed: [{ fromT, toT }] }
 * @returns raw fixes as the app receives them: { t (delivery, truth s), lat, lng, accuracy, speed (km/h), heading, timestamp }
 */
export function phoneFixes(truth, opts) {
  const { rand, quality = 1, env = () => "open", tunnels = [], clockOffsetMs = 0, doppler = true, everyS = 1, outlierPerHour = 2, killed = [] } = opts;
  const SIGMA = { open: 2.8, forest: 5.5, city: 6.5 };
  const tau = 40;
  const a = Math.exp(-1 / tau);
  const b = Math.sqrt(1 - a * a);
  let gx = rand.normal() * SIGMA.open * quality;
  let gy = rand.normal() * SIGMA.open * quality;
  let burst = null; // { until, ex, ey }
  let exitErr = null; // { t0, ex, ey }
  let lastBefore = null; // last fix before a tunnel (stale re-delivery)
  let inTunnel = false;
  const out = [];
  for (const x of truth) {
    const where = env(x);
    const sig = SIGMA[where] * quality;
    gx = a * gx + b * rand.normal() * sig;
    gy = a * gy + b * rand.normal() * sig;

    const tunnel = tunnels.some((tu) => x.along >= tu.from && x.along <= tu.to && x.phase !== "off-route");
    if (tunnel) {
      inTunnel = true;
      continue;
    }
    if (inTunnel) {
      inTunnel = false;
      const ang = rand() * 2 * Math.PI;
      const mag = rand.range(60, 160);
      exitErr = { t0: x.t, ex: Math.cos(ang) * mag, ey: Math.sin(ang) * mag };
      if (lastBefore && rand() < 0.5) out.push({ ...lastBefore, t: x.t, timestamp: x.t * 1000 + clockOffsetMs, stale: true });
    }
    if (killed.some((k) => x.t >= k.fromT && x.t < k.toT)) continue; // phone killed the app
    if (x.t % everyS !== 0) continue;

    let ex = gx + rand.normal() * 1.2 * quality;
    let ey = gy + rand.normal() * 1.2 * quality;
    let acc = Math.sqrt(sig * sig + 1.4) * Math.exp(rand.normal() * 0.3);

    if (where === "city" && !burst && rand() < 1 / 240) {
      const h = (x.heading ?? rand() * 360) + (rand() < 0.5 ? 90 : -90) + rand.normal() * 25;
      const mag = rand.range(15, 45);
      burst = { until: x.t + rand.range(5, 25), ex: Math.sin(h * DEG) * mag, ey: Math.cos(h * DEG) * mag };
    }
    if (burst && x.t > burst.until) burst = null;
    if (burst) {
      ex += burst.ex;
      ey += burst.ey;
      acc *= 0.6; // the phone doesn't know it's being fooled
    }
    if (exitErr) {
      const k = Math.exp(-(x.t - exitErr.t0) / 4);
      if (k < 0.02) exitErr = null;
      else {
        ex += exitErr.ex * k;
        ey += exitErr.ey * k;
        acc = Math.max(acc, 45 * k);
      }
    }

    const moving = x.speed > 1.5;
    let fix = {
      t: x.t, // when the app gets it (truth seconds)
      lat: 0,
      lng: 0,
      accuracy: Math.round(Math.max(3, acc) * 10) / 10,
      speed: doppler ? Math.max(0, x.speed + rand.normal() * 0.25) * 3.6 : null,
      heading: doppler && moving ? (x.heading + rand.normal() * 3 + 360) % 360 : null,
      timestamp: x.t * 1000 + clockOffsetMs + Math.round(rand.normal() * 40),
    };
    if (doppler && !moving) fix.speed = rand() < 0.8 ? 0 : rand.range(0.3, 1.5);
    [fix.lat, fix.lng] = offset([x.lat, x.lng], ex, ey);

    if (rand() < outlierPerHour / 3600) {
      // Wi-Fi / cell fix: far off, honest-ish accuracy, no Doppler.
      const ang = rand() * 2 * Math.PI;
      const mag = rand.range(300, 2500);
      [fix.lat, fix.lng] = offset([x.lat, x.lng], Math.cos(ang) * mag, Math.sin(ang) * mag);
      fix = { ...fix, accuracy: Math.round(rand.range(25, 90)), speed: null, heading: null, outlier: true };
    }
    lastBefore = fix;
    out.push(fix);
  }
  return out;
}
