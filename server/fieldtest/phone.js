/**
 * A rider's phone running the NavNet ride screen, on a virtual clock.
 *
 * Uses the app's own modules (GPS filter, on-device navigation, offline buffer, batch upload)
 * and copies the ride screen's timing (client/src/pages/user/TripDashboard.jsx):
 *   - every cleaned fix → on-device navigation + spoken cues; sent at most every 3 s
 *     (15 s below 25 % battery, 30 s below 10 %), the newest position going out on a trailing timer
 *   - no connection → positions saved on the phone; back online → uploaded in 200-point batches,
 *     retried every 15 s
 *   - a parked phone re-confirms its position every 20 s
 *   - a send nobody answers within 10 s means "no signal" (the transport is dropped)
 */
import { register } from "node:module";

register("./resolve.mjs", import.meta.url);

// Each phone has its own storage; phones are stepped one at a time, so swapping is safe.
let store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

const { GpsFilter, trustedHeading } = await import("../../client/src/utils/gpsFilter.js");
const { navStep, prepareRoute } = await import("../../client/src/hooks/useRideNav.js");
const { voiceCues } = await import("../../client/src/utils/guidance.js");
const { bufferPosition, bufferedCount, flushPositions } = await import("../../client/src/utils/locationBuffer.js");

const sendInterval = (battery) => (battery == null ? 3000 : battery < 10 ? 30000 : battery < 25 ? 15000 : 3000);

export class Phone {
  /**
   * @param o { name, userId, tripId, trip, server (ServerLink), battery, drainPerHour, signal(now) → bool, log }
   */
  constructor(o) {
    Object.assign(this, o);
    this.storage = new Map();
    this.filter = new GpsFilter();
    this.route = prepareRoute(o.trip);
    this.navState = {};
    this.known = { progress: null, arrived: false };
    this.position = null;
    this.nav = null;
    this.connected = false;
    this.lastSent = 0;
    this.trailingAt = null;
    this.nextTick = 0;
    this.nextParked = 0;
    this.nextFlush = 0;
    this.spoken = {};
    this.cues = []; // { t, kind, text, along (route position of the turn), distance }
    this.navLog = []; // { t, progress, offRoute, arrived, remaining, eta }
    this.sent = 0;
    this.lost = 0;
    this.offlineSince = null;
    this.reconnectAt = null;
    this.offlineLog = []; // { from, to } when the ride screen had no connection
    this.dead = false;
  }

  /** The phone's battery manager kills the app (Xiaomi/Oppo/Vivo…): no GPS, no sending. */
  kill() {
    this.dead = true;
    if (this.connected) {
      this.connected = false;
      this.offlineLog.push({ from: Date.now(), to: null });
      this.server.disconnect(this.userId);
    }
  }

  /** The rider opens NavNet again: a fresh app (filter, navigation), saved positions kept. */
  async restart() {
    this.dead = false;
    this.filter = new GpsFilter();
    this.navState = {};
    this.position = null;
    this.trailingAt = null;
    this.spoken = {};
    this.known = await this.server.me(this.userId); // trip:join snapshot
  }

  payload(p) {
    return {
      lat: p.lat,
      lng: p.lng,
      speed: p.speed,
      heading: trustedHeading(p),
      accuracy: p.raw?.accuracy ?? p.accuracy,
      battery: Math.round(this.battery),
      recordedAt: p.timestamp || Date.now(),
    };
  }

  /** A fix from the phone's GPS. */
  async gps(raw) {
    store = this.storage;
    const clean = this.filter.push(raw);
    if (clean) await this.setPosition(clean);
  }

  async setPosition(p) {
    this.position = p;
    const t = Date.now();
    this.nav = navStep(this.route, this.trip, p, this.navState, this.known);
    this.navLog.push({ t, ts: p.timestamp, spd: p.speed, hdg: p.heading, progress: this.nav.progress, offRoute: this.nav.offRoute, offBy: this.nav.offRouteBy, arrived: this.nav.arrived, remaining: this.nav.remaining, eta: this.nav.etaSeconds, lat: p.lat, lng: p.lng });
    this.voice(t);
    if (!this.connected || this.flushing) {
      bufferPosition(this.tripId, this.payload(p));
      return;
    }
    const wait = sendInterval(this.battery) - (t - this.lastSent);
    if (wait <= 0) await this.send();
    else this.trailingAt = this.lastSent + sendInterval(this.battery);
  }

  /** Spoken cues: the ride screen's own decision (utils/guidance.js voiceCues). */
  voice(t) {
    for (const c of voiceCues(this.nav, this.spoken, this.position?.speed)) {
      const turn = c.turn;
      this.cues.push({ t, kind: c.kind, text: c.text, then: c.then ? { along: c.then.along, side: c.then.side } : null, ...(turn && { along: turn.along, side: turn.side, type: turn.type, distance: turn.distance, kmh: this.position?.speed }) });
    }
  }

  async send(payload = this.payload(this.position)) {
    this.lastSent = Date.now();
    this.trailingAt = null;
    if (!this.signal(this.lastSent)) {
      // Nobody answers; after 10 s the ride screen gives up, drops the connection and saves it.
      this.lost += 1;
      bufferPosition(this.tripId, payload);
      this.dropAt ??= this.lastSent + 10000;
      return;
    }
    this.sent += 1;
    const res = await this.server.location(this.userId, payload);
    if (res?.member) this.known = { progress: res.member.progress, arrived: !!res.member.arrivedAt };
  }

  /** Called every virtual second. */
  async step() {
    store = this.storage;
    const now = Date.now();
    const signal = this.signal(now);
    // Connection state: drops 10 s after the first unanswered send (or the heartbeat, ~15 s);
    // comes back a few seconds after the signal does.
    if (this.connected && !signal) {
      this.dropAt ??= now + 15000;
      if (now >= this.dropAt) {
        this.connected = false;
        this.dropAt = null;
        this.offlineSince = now;
        this.offlineLog.push({ from: now, to: null });
        this.server.disconnect(this.userId);
      }
    } else if (!this.connected && signal) {
      this.reconnectAt ??= now + 4000;
      if (now >= this.reconnectAt) {
        this.connected = true;
        this.reconnectAt = null;
        this.offlineSince = null;
        const o = this.offlineLog[this.offlineLog.length - 1];
        if (o && o.to == null) o.to = now;
        this.server.connect(this.userId);
        this.nextFlush = now; // the flush effect runs as soon as the screen sees "connected"
      }
    } else if (signal) this.dropAt = null;
    if (!signal) this.reconnectAt = null;

    this.battery = Math.max(1, this.battery - this.drainPerHour / 3600);

    if (now >= this.nextFlush && this.connected) {
      this.nextFlush = now + 15000;
      if (bufferedCount(this.tripId)) {
        this.flushing = true;
        try {
          // The phone waits between chunks; on the virtual clock that's the server link's business.
          await flushPositions(this.tripId, (event, data) => this.server.batch(this.userId, data.points), { pause: async (ms) => this.server.pause(this.userId, ms) });
          this.flushOk = (this.flushOk || 0) + 1;
        } catch (e) {
          this.flushFail = (this.flushFail || 0) + 1;
          this.flushErrors ??= new Set();
          this.flushErrors.add(e.message);
        } finally {
          this.flushing = false;
        }
      }
    }

    if (now >= this.nextTick) {
      this.nextTick = now + 3000;
      const moved = this.filter.tick(now);
      if (moved) await this.setPosition(moved);
    }
    if (this.trailingAt != null && now >= this.trailingAt && this.connected) await this.send();
    if (now >= this.nextParked && this.connected && !this.flushing) {
      this.nextParked = now + 5000;
      const p = this.position;
      if (p && now - this.lastSent >= 20000 && (p.speed ?? 0) <= 3) await this.send({ ...this.payload(p), recordedAt: now });
    }
  }
}
