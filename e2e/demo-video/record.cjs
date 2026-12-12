// Group ride video: six riders on a real road route through Pune's old city, in real time.
//
// Records two views side by side:
//  • one rider's phone — the NavNet web app inside the APK, with Capacitor's Android bridge and a
//    stand-in for the Java side that feeds GPS fixes (same set-up as the lock-screen test);
//  • the captain's live map on a desktop (/admin/monitor/:id).
// The other five riders are Socket.IO clients that send their position every 3 s, as the app
// does on a phone. Map tiles are the real OpenFreeMap tiles; the route comes from OSRM through
// NavNet's own /api/geo/route.
//
// usage (from the repo root, with Postgres running and nothing else on ports 5000/5173):
//   node e2e/demo-video/record.cjs [outDir]       frames + timeline.json (default: <tmp>/navnet-demo-video)
//   node e2e/demo-video/compose.cjs <outDir> docs/demo/navnet-group-ride.mp4
// Needs Node playwright (npm install --no-save playwright && npx playwright install chromium),
// ffmpeg with libx264, and internet access to tiles.openfreemap.org and router.project-osrm.org.
// See README.md in this folder.
const { chromium } = require("playwright");
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "../..");
const { io } = require(`${ROOT}/server/node_modules/socket.io-client`);
const OUT = path.resolve(process.argv[2] || path.join(require("os").tmpdir(), "navnet-demo-video"));
const RIDE_S = Number(process.env.RIDE_S || 170); // upper bound: the recording ends 13 s after the group is back together
const API = "http://localhost:5000/api";
const B = "http://localhost:5173";
const RUN = String(Date.now()).slice(-6);
const PROXY = process.env.HTTPS_PROXY || process.env.https_proxy;
const GAP_LIMIT = 400; // m: the captain is alerted when someone is this far behind the front
fs.mkdirSync(OUT, { recursive: true });
const T00 = Date.now();
const say = (...a) => console.log(`[${((Date.now() - T00) / 1000).toFixed(1).padStart(6)}s]`, ...a);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ───────────── Geometry ─────────────
const rad = (d) => (d * Math.PI) / 180;
const deg = (r) => (r * 180) / Math.PI;
const hav = (a, b) => {
  const h = Math.sin(rad(b[0] - a[0]) / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(rad(b[1] - a[1]) / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
};
const bearing = (a, b) => {
  const y = Math.sin(rad(b[1] - a[1])) * Math.cos(rad(b[0]));
  const x = Math.cos(rad(a[0])) * Math.sin(rad(b[0])) - Math.sin(rad(a[0])) * Math.cos(rad(b[0])) * Math.cos(rad(b[1] - a[1]));
  return (deg(Math.atan2(y, x)) + 360) % 360;
};
const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
let LINE = [];
let CUM = [];
let TOTAL = 0;
const vertexAt = (m) => {
  let lo = 0;
  let hi = CUM.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (CUM[mid] <= m) lo = mid;
    else hi = mid - 1;
  }
  return Math.min(lo, CUM.length - 2);
};
const at = (m) => {
  m = Math.max(0, Math.min(TOTAL, m));
  const i = vertexAt(m);
  return lerp(LINE[i], LINE[i + 1], (m - CUM[i]) / (CUM[i + 1] - CUM[i] || 1));
};
const headingAt = (m) => bearing(at(m - 4), at(m + 4));

// Riding speed along the route: by road, and slower through corners.
function speedProfile(steps) {
  const names = [];
  let si = 0;
  for (let i = 0; i < LINE.length; i++) {
    while (si + 1 < steps.length && steps[si + 1].index <= i) si++;
    names.push(steps[si]?.name || "");
  }
  const corners = [];
  for (let i = 1; i < LINE.length - 1; i++) {
    const a = at(CUM[i] - 8);
    const c = at(CUM[i] + 8);
    const turn = Math.abs(((bearing(LINE[i], c) - bearing(a, LINE[i]) + 540) % 360) - 180);
    if (turn > 30) corners.push({ s: CUM[i], turn });
  }
  const grid = [];
  for (let s = 0; s <= TOTAL + 4; s += 2) {
    const base = /Laxmi/i.test(names[vertexAt(s)]) ? 6.4 : 8.3; // ≈ 23 / 30 km/h
    let v = base;
    for (const c of corners) {
      const d = Math.abs(c.s - s);
      const vc = c.turn > 65 ? 3.6 : 5.2;
      if (d < 45) v = Math.min(v, vc + (base - vc) * (d / 45));
    }
    grid.push(v);
  }
  return { vmax: (s) => grid[Math.max(0, Math.min(grid.length - 1, Math.round(s / 2)))], corners };
}

// ───────────── Servers ─────────────
const serverLog = fs.openSync(path.join(OUT, "servers.log"), "a");
const procs = [];
const start = (cmd, args, cwd, env) => {
  const p = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", serverLog, serverLog], detached: true });
  procs.push(p);
  return p;
};
const stopAll = () => {
  for (const p of procs) {
    try {
      process.kill(-p.pid, "SIGTERM");
    } catch {}
  }
};
async function up(url, ms = 90000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if ((await fetch(url)).status < 500) return;
    } catch {}
    await wait(500);
  }
  throw new Error(`${url} didn't come up`);
}
async function api(p, token, method, body) {
  const res = await fetch(API + p, {
    method: method || (body !== undefined ? "POST" : "GET"),
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`${p}: ${res.status} ${JSON.stringify(json).slice(0, 400)}`);
  return json.data;
}
const envValue = (key, dflt) => {
  if (process.env[key]) return process.env[key];
  try {
    const line = fs.readFileSync(`${ROOT}/server/.env`, "utf8").split("\n").find((l) => l.startsWith(key + "="));
    return line ? line.slice(key.length + 1).trim() : dflt;
  } catch {
    return dflt;
  }
};

// ───────────── The phone: Capacitor's Android bridge + a stand-in for the Java side ─────────────
const bridgeJs = fs.readFileSync(`${ROOT}/client/node_modules/@capacitor/android/capacitor/src/main/assets/native-bridge.js`, "utf8");
const promise = (names) => names.map((name) => ({ name, rtype: "promise" }));
const headers = [
  {
    name: "LocalNotifications",
    methods: promise(["schedule", "update", "cancel", "cancelAll", "getPending", "registerActionTypes", "areEnabled", "getDeliveredNotifications", "removeDeliveredNotifications", "removeAllDeliveredNotifications", "createChannel", "deleteChannel", "listChannels", "checkPermissions", "requestPermissions", "removeAllListeners"]),
  },
  { name: "BackgroundGeolocation", methods: [{ name: "addWatcher", rtype: "callback" }, ...promise(["removeWatcher", "openSettings", "checkPermissions", "requestPermissions", "removeAllListeners"])] },
];
const androidSide = `
(() => {
  window.Capacitor = { DEBUG: false, isLoggingEnabled: false, Plugins: {} };
  window.WEBVIEW_SERVER_URL = location.origin;
  const N = (window.__native = { watchers: [] });
  const reply = (call, data) => setTimeout(() => window.Capacitor.fromNative({ callbackId: call.callbackId, pluginId: call.pluginId, methodName: call.methodName, success: true, data }), 5);
  window.androidBridge = {
    postMessage(json) {
      const call = JSON.parse(json);
      if (call.type) return;
      switch (call.pluginId + "." + call.methodName) {
        case "LocalNotifications.checkPermissions":
        case "LocalNotifications.requestPermissions":
          return reply(call, { display: "granted" });
        case "LocalNotifications.schedule":
          return reply(call, { notifications: (call.options.notifications || []).map((n) => ({ id: n.id })) });
        case "BackgroundGeolocation.addWatcher":
          N.watchers.push(call.callbackId);
          return;
        case "BackgroundGeolocation.removeWatcher":
          N.watchers = N.watchers.filter((id) => id !== call.options.id);
          return reply(call, {});
        default:
          return reply(call, {});
      }
    },
  };
  N.gps = (lat, lng, speed, bearing) => {
    for (const id of N.watchers)
      window.Capacitor.fromNative({ callbackId: id, pluginId: "BackgroundGeolocation", methodName: "addWatcher", success: true, save: true,
        data: { latitude: lat, longitude: lng, accuracy: 4, altitude: 560, altitudeAccuracy: 3, simulated: false, speed, bearing, time: Date.now() } });
    return N.watchers.length;
  };
})();
${bridgeJs}
window.Capacitor.PluginHeaders = ${JSON.stringify(headers)};
`;
const signIn = (auth, extra = {}) => `
try {
  localStorage.setItem("navnet-token", ${JSON.stringify(auth.token)});
  localStorage.setItem("navnet-user", ${JSON.stringify(JSON.stringify(auth.user))});
  for (const [k, v] of Object.entries(${JSON.stringify(extra)})) localStorage.setItem(k, v);
} catch {}
`;

// ───────────── Screen recording: Chrome's screencast, full-quality JPEG frames + timestamps ─────────────
async function screencast(page, dir, w, h) {
  fs.mkdirSync(dir, { recursive: true });
  const cdp = await page.context().newCDPSession(page);
  const frames = [];
  let n = 0;
  cdp.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
    const file = `f${String(n++).padStart(6, "0")}.jpg`;
    frames.push([file, metadata.timestamp ?? Date.now() / 1000]);
    fs.writeFileSync(path.join(dir, file), Buffer.from(data, "base64"));
    cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  });
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 90, maxWidth: w, maxHeight: h, everyNthFrame: 1 });
  return {
    frames,
    stop: async () => {
      await cdp.send("Page.stopScreencast").catch(() => {});
      fs.writeFileSync(path.join(dir, "frames.json"), JSON.stringify(frames));
    },
  };
}

// ───────────── Main ─────────────
const RIDERS = [
  { name: "Aarav Kulkarni", s0: 430, k: 1.0, phase: 0.3 },
  { name: "Kabir Deshmukh", s0: 390, k: 0.99, phase: 2.1 },
  { name: "Diya Patil", s0: 350, k: 1.0, phase: 4.0, phone: true },
  { name: "Meera Joshi", s0: 310, k: 1.01, phase: 1.2 },
  { name: "Rohan Shinde", s0: 270, k: 0.98, phase: 5.1 },
  { name: "Ishaan Gokhale", s0: 230, k: 1.0, phase: 3.3, signal: "approach" },
];

async function main() {
  // Group-safety checks every 2 s instead of 15, so the gap alert lands promptly. Behind an HTTPS
  // proxy, Node's fetch (OSRM routing) needs NODE_USE_ENV_PROXY to use it.
  start("node", ["src/server.js"], `${ROOT}/server`, { SWEEP_INTERVAL_SECONDS: "2", ...(PROXY ? { NODE_USE_ENV_PROXY: "1" } : {}) });
  start("npx", ["vite", "--port", "5173", "--strictPort"], `${ROOT}/client`, { VITE_API_URL: "" });
  await up(`${API}/health`);
  await up(B);
  say("servers up");

  const pw = "Ride2026x";
  const cap = await api("/auth/register", null, "POST", { name: "Nikhil Pawar", email: `cap${RUN}@ride.dev`, password: pw, role: "ADMIN", adminCode: envValue("ADMIN_SIGNUP_CODE", "NAVNET-ADMIN-2026") });

  // The route, from NavNet's own routing endpoint (OSRM): Shaniwar Wada → Shivaji Road → right at
  // Dagdusheth Ganpati onto Laxmi Road → over the river to Deccan Gymkhana.
  const route = await api("/geo/route", cap.token, "POST", { coordinates: [[18.5196, 73.8556], [18.5142, 73.85], [18.51622, 73.84275]], profile: "driving" });
  route.steps = (route.steps || []).filter((s) => s.type !== "waypoint"); // the via point only shapes the route
  LINE = route.geometry;
  CUM = [0];
  for (let i = 1; i < LINE.length; i++) CUM.push(CUM[i - 1] + hav(LINE[i - 1], LINE[i]));
  TOTAL = CUM[CUM.length - 1];
  const prof = speedProfile(route.steps);
  const laxmi = route.steps.find((s) => /Laxmi/i.test(s.name || ""));
  const TURN_S = CUM[laxmi.index];
  const STOP_LINE = TURN_S - 22; // the signal at Dagdusheth Ganpati chowk
  say(`route ${Math.round(TOTAL)} m via ${route.provider}, ${route.steps.length} steps; right turn onto Laxmi Road at ${Math.round(TURN_S)} m; corners: ${prof.corners.map((c) => `${Math.round(c.s)}m/${Math.round(c.turn)}°`).join(" ")}`);
  fs.writeFileSync(path.join(OUT, "route.json"), JSON.stringify(route));

  const dep = new Date(Date.now() - 5 * 60e3);
  const trip = await api("/trips", cap.token, "POST", {
    name: "Pune Old City Ride",
    description: "Early morning ride: Shaniwar Wada to Deccan by Laxmi Road",
    start: { name: "Shaniwar Wada, Pune", lat: LINE[0][0], lng: LINE[0][1] },
    destination: { name: "Deccan Gymkhana, Pune", lat: LINE[LINE.length - 1][0], lng: LINE[LINE.length - 1][1] },
    waypoints: [],
    checkpoints: [{ name: "Chai stop", category: "BREAKFAST", lat: at(TOTAL - 520)[0], lng: at(TOTAL - 520)[1] }],
    route,
    groupCode: `PUNE${RUN.slice(-3)}`,
    groupPassword: "chai123",
    maxMembers: 10,
    vehicleType: "BIKE",
    speedLimitKmh: 50,
    gapAlertMeters: GAP_LIMIT,
    departureTime: dep.toISOString(),
    expectedArrival: new Date(dep.getTime() + 3600e3).toISOString(),
  });
  const invite = (await api(`/trips/${trip.id}/invite`, cap.token, "POST")).token;
  for (const [i, r] of RIDERS.entries()) {
    r.auth = await api("/auth/register", null, "POST", { name: r.name, email: `rider${i}${RUN}@ride.dev`, password: pw, role: "USER" });
    await api("/trips/join", r.auth.token, "POST", { invite });
  }
  await api(`/trips/${trip.id}/status`, cap.token, "PATCH", { action: "start" });
  say(`trip ${trip.id} started with ${RIDERS.length} riders`);

  // What the captain's screen is told (for the captions, and to end Ishaan's red light).
  const events = [];
  const capSock = io("http://localhost:5000", { auth: { token: cap.token }, transports: ["websocket"] });
  await new Promise((r) => capSock.on("connect", r));
  await new Promise((r) => capSock.emit("trip:join", { tripId: trip.id }, r));
  const note = (type, detail) => {
    events.push({ at: Date.now(), type, detail });
    say(`EVENT ${type}: ${detail}`);
  };
  capSock.on("alert:new", (a) => note(`alert:${a.type}`, a.message));
  capSock.on("convoy:turn-cleared", (d) => note("turn-cleared", JSON.stringify(d)));
  capSock.on("group:together", (d) => note("group-together", JSON.stringify(d)));
  capSock.on("checkpoint:visited", (d) => note("checkpoint", d.checkpointName));

  // Five riders' phones as Socket.IO clients.
  for (const r of RIDERS.filter((x) => !x.phone)) {
    r.sock = io("http://localhost:5000", { auth: { token: r.auth.token }, transports: ["websocket"] });
    await new Promise((res) => r.sock.on("connect", res));
    await new Promise((res) => r.sock.emit("trip:join", { tripId: trip.id }, res));
  }
  for (const r of RIDERS) {
    r.s = r.s0;
    r.v = prof.vmax(r.s) * r.k;
    r.battery = 70 + Math.round(Math.random() * 25);
  }
  const sendFix = (r) =>
    new Promise((res) => {
      const [lat, lng] = at(r.s);
      r.sock.emit("location:update", { tripId: trip.id, lat, lng, speed: +(r.v * 3.6).toFixed(1), heading: Math.round(headingAt(r.s)), accuracy: 5, battery: r.battery, recordedAt: Date.now() }, (ack) => {
        if (ack && (ack.ok === false || ack.data?.ignored || ack.data?.throttled)) say(`${r.name} location not taken: ${JSON.stringify(ack).slice(0, 200)}`);
        res();
      });
    });
  for (const r of RIDERS.filter((x) => !x.phone)) await sendFix(r);

  // Browsers: one each, so each gets its own GPU process.
  const launch = () => chromium.launch({ proxy: PROXY ? { server: PROXY, bypass: "localhost,127.0.0.1" } : undefined, args: ["--ignore-gpu-blocklist", "--enable-unsafe-swiftshader"] });
  const [capBrowser, phoneBrowser] = await Promise.all([launch(), launch()]);
  const errors = [];

  // Captain at a desk.
  const capCtx = await capBrowser.newContext({ viewport: { width: 1085, height: 768 }, deviceScaleFactor: 1.25, timezoneId: "Asia/Kolkata" });
  await capCtx.addInitScript(signIn(cap));
  const capPage = await capCtx.newPage();
  capPage.on("pageerror", (e) => errors.push(`captain: ${e}`));
  await capPage.goto(`${B}/admin/monitor/${trip.id}`);
  await capPage.waitForSelector(".maplibregl-canvas", { timeout: 30000 });

  // Diya's phone, in the 3D navigation view.
  const diya = RIDERS.find((r) => r.phone);
  const phoneCtx = await phoneBrowser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, timezoneId: "Asia/Kolkata" });
  await phoneCtx.addInitScript(androidSide);
  await phoneCtx.addInitScript(signIn(diya.auth, { "navnet-heading-up": "1", "navnet-location-explained": "yes" }));
  const phone = await phoneCtx.newPage();
  phone.on("pageerror", (e) => errors.push(`phone: ${e}`));
  await phone.goto(`${B}/user/trip/${trip.id}`);
  await phone.waitForFunction(() => window.__native.watchers.length > 0, null, { timeout: 30000 });
  const gps = (r) => phone.evaluate(([a, b, v, h]) => window.__native.gps(a, b, v, h), [...at(r.s), r.v, headingAt(r.s)]);
  for (let i = 0; i < 4; i++) (await gps(diya), await wait(1000));
  const tab = capPage.locator("button", { hasText: /^Riders/ }).first();
  if (await tab.count()) await tab.click();
  await capPage.locator("button[aria-label='Show whole convoy']").click();
  say("pages open; letting map tiles load");
  for (let i = 0; i < 8; i++) {
    await gps(diya);
    for (const r of RIDERS.filter((x) => !x.phone)) await sendFix(r);
    await wait(1000);
  }
  await capPage.locator("button[aria-label='Show whole convoy']").click();
  await wait(1500);

  // ── Record ──
  const capRec = await screencast(capPage, path.join(OUT, "captain"), 1356, 960);
  const phoneRec = await screencast(phone, path.join(OUT, "phone"), 780, 1688);
  await wait(300);
  const t0 = Date.now();
  say("recording");
  const T = () => (Date.now() - t0) / 1000;

  // Riding physics, 10 times a second.
  let last = Date.now();
  const physics = setInterval(() => {
    const now = Date.now();
    const dt = Math.min(0.3, (now - last) / 1000);
    last = now;
    const t = (now - t0) / 1000;
    // After the captain's "Slow down, keep the group together", the group eases off until
    // everyone is back together.
    const heard = events.find((e) => e.type === "broadcast-sent");
    const together = events.find((e) => e.type === "group-together");
    const slow = heard && now - heard.at > 1500 && !(together && now - together.at > 2000) ? 0.55 : 1;
    RIDERS.forEach((r, i) => {
      const front = RIDERS[i - 1];
      let target = prof.vmax(r.s) * r.k * slow * (1 + 0.06 * Math.sin((2 * Math.PI * t) / 29 + r.phase));
      if (r.signal === "approach" && STOP_LINE - r.s <= (r.v * r.v) / (2 * 2.2) + 0.3) {
        r.signal = "braking";
        note("ishaan-braking", `at ${Math.round(r.s)} m`);
      }
      if (r.signal === "braking" || r.signal === "stopped") {
        target = 0;
        if (r.signal === "braking" && (r.v < 0.15 || r.s >= STOP_LINE)) {
          r.signal = "stopped";
          r.v = 0;
          note("ishaan-stopped", `at ${Math.round(r.s)} m`);
        }
        const alerted = events.find((e) => e.type === "alert:GAP");
        if (r.signal === "stopped" && ((alerted && now - alerted.at > 4000) || t > 75)) {
          r.signal = "catchup";
          note("ishaan-go", "light turns green");
        }
      }
      if (r.signal === "catchup") {
        target = prof.vmax(r.s) * 1.5;
        if (front && front.s - r.s < 30) (r.signal = "done"), note("ishaan-caught-up", "back with the group");
      }
      if (front && r.signal !== "catchup") {
        const gap = front.s - r.s;
        const want = 10 + 2.2 * front.v;
        if (gap < want) target = Math.min(target, front.v * Math.max(0, (gap - 6) / (want - 6)));
      }
      const dv = target - r.v;
      r.v = Math.max(0, r.v + Math.max(-3 * dt, Math.min(r.signal === "catchup" ? 1.6 * dt : 1.1 * dt, dv)));
      if (r.signal === "stopped") r.v = 0;
      r.s = Math.min(TOTAL, r.s + r.v * dt);
    });
  }, 100);

  // Phones report: the five every 3 s (as the app does), staggered; Diya's GPS once a second.
  const timers = RIDERS.filter((x) => !x.phone).map((r, i) => {
    const h = { stop: false };
    (async () => {
      await wait(i * 600);
      while (!h.stop) {
        await sendFix(r);
        await wait(3000);
      }
    })();
    return h;
  });
  let phoneStop = false;
  (async () => {
    while (!phoneStop) {
      await gps(diya).catch(() => {});
      await wait(1000);
    }
  })();

  // The captain: zoom in on the group, keep it in view, and zoom out to the whole route at the end.
  // The side panel covers the left part of the map canvas: keep the riders in the part you can see.
  // The map's "=" key zooms around the canvas centre, though, so zoom with the group there.
  const view = await capPage.evaluate(() => {
    const c = document.querySelector(".maplibregl-canvas").getBoundingClientRect();
    let left = c.left;
    for (let x = c.left + 2; x < c.right; x += 4) {
      const el = document.elementFromPoint(x, c.top + c.height * 0.72);
      if (el && el.closest(".maplibregl-map")) {
        left = x;
        break;
      }
    }
    return { left, right: c.right, top: c.top, bottom: c.bottom, cx: c.left + c.width / 2, cy: c.top + c.height / 2 };
  });
  const zoomCentre = { x: view.cx, y: view.cy };
  const centre = { x: (view.left + view.right) / 2, y: (view.top + view.bottom) / 2 + 30 };
  say(`map canvas centre ${Math.round(zoomCentre.x)},${Math.round(zoomCentre.y)}; visible map ${Math.round(view.left)}–${Math.round(view.right)}, centre ${Math.round(centre.x)},${Math.round(centre.y)}`);
  const markerCentroid = () =>
    capPage.evaluate(() => {
      const pts = [...document.querySelectorAll(".nn-member")].map((e) => e.getBoundingClientRect()).map((r) => [r.x + r.width / 2, r.y + r.height / 2]);
      if (!pts.length) return null;
      const xs = pts.map((p) => p[0]);
      const ys = pts.map((p) => p[1]);
      return { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2, w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys), all: pts };
    });
  // The map's own keyboard controls: arrows pan 100 px, "=" zooms in one level, around the centre.
  const recentre = async (limit = 4, target = centre) => {
    const c = await markerCentroid();
    if (!c) return;
    await capPage.focus(".maplibregl-canvas");
    const nx = Math.max(-limit, Math.min(limit, Math.round((c.x - target.x) / 100)));
    const ny = Math.max(-limit, Math.min(limit, Math.round((c.y - target.y) / 100)));
    for (let i = 0; i < Math.abs(nx); i++) (await capPage.keyboard.press(nx > 0 ? "ArrowRight" : "ArrowLeft"), await wait(120));
    for (let i = 0; i < Math.abs(ny); i++) (await capPage.keyboard.press(ny > 0 ? "ArrowDown" : "ArrowUp"), await wait(120));
    return nx || ny;
  };

  let lastPan = 0;
  let zoomed = false;
  let zoomedOut = false;
  let broadcast = false;
  let wide = false;
  let endAt = RIDE_S;
  while (T() < endAt) {
    const t = T();
    const together = events.find((e) => e.type === "group-together");
    if (together) endAt = Math.min(endAt, (together.at - t0) / 1000 + 13);
    if (t > 4 && !zoomed) {
      zoomed = true;
      await recentre(6, zoomCentre);
      await wait(700);
      await capPage.keyboard.press("Equal");
      await wait(1000);
      await recentre(4, zoomCentre);
      await wait(600);
      await capPage.keyboard.press("Equal");
      await wait(1000);
      await recentre(4);
      lastPan = T();
      note("captain-zoomed-in", "");
    } else if (zoomed && !broadcast && events.some((e) => e.type === "alert:GAP" && Date.now() - e.at > 2500)) {
      // The captain reacts to the gap alert with a one-tap broadcast to every rider.
      broadcast = true;
      await capPage.getByRole("button", { name: "Broadcast", exact: true }).first().click({ timeout: 5000 }).catch((e) => note("broadcast-failed", String(e).slice(0, 300)));
      await wait(1300);
      try {
        await capPage.getByRole("button", { name: "Slow down, keep the group together" }).first().click({ timeout: 5000 });
        await wait(1500);
        await capPage.getByRole("button", { name: /Send broadcast/ }).first().click({ timeout: 5000 });
        note("broadcast-sent", "Slow down, keep the group together");
      } catch (e) {
        note("broadcast-failed", String(e).slice(0, 300));
        await capPage.keyboard.press("Escape").catch(() => {});
      }
      await wait(800);
    } else if (zoomed && !zoomedOut && t > endAt - 8) {
      zoomedOut = true;
      await capPage.locator("button[aria-label='Show whole convoy']").click();
      note("captain-whole-route", "");
    } else if (zoomed && !zoomedOut && t - lastPan > 3) {
      const c = await markerCentroid();
      const vw = view.right - view.left;
      const vh = view.bottom - view.top - 80;
      if (c && !wide && (c.w > 0.7 * vw || c.h > 0.7 * vh)) {
        // Riders spread too far to fit: step back one zoom level (around the canvas centre).
        wide = true;
        await recentre(4, zoomCentre);
        await wait(500);
        await capPage.keyboard.press("Minus");
        await wait(900);
        await recentre(4);
        lastPan = T();
        note("captain-zoom-out-one", `spread ${Math.round(c.w)}x${Math.round(c.h)} px`);
      } else if (c && wide && c.w < 0.3 * vw && c.h < 0.3 * vh) {
        wide = false;
        await recentre(4, zoomCentre);
        await wait(500);
        await capPage.keyboard.press("Equal");
        await wait(900);
        await recentre(4);
        lastPan = T();
        note("captain-zoom-in-one", `spread ${Math.round(c.w)}x${Math.round(c.h)} px`);
      } else if (c && (Math.abs(c.x - centre.x) > 110 || Math.abs(c.y - centre.y) > 100)) {
        await recentre(2);
        lastPan = T();
      }
    }
    await wait(400);
  }

  // ── Stop ──
  clearInterval(physics);
  timers.forEach((h) => (h.stop = true));
  phoneStop = true;
  await capRec.stop();
  await phoneRec.stop();
  const t1 = Date.now();
  say(`recorded ${((t1 - t0) / 1000).toFixed(1)} s: captain ${capRec.frames.length} frames, phone ${phoneRec.frames.length} frames`);
  await capPage.screenshot({ path: path.join(OUT, "captain-end.png") });
  await phone.screenshot({ path: path.join(OUT, "phone-end.png") });
  fs.writeFileSync(
    path.join(OUT, "timeline.json"),
    JSON.stringify({ t0, t1, events: events.map((e) => ({ ...e, t: (e.at - t0) / 1000 })), riders: RIDERS.map((r) => ({ name: r.name, s: Math.round(r.s) })), errors }, null, 1),
  );
  if (errors.length) say(`page errors: ${errors.slice(0, 5).join(" | ")}`);
  say(`frames and timeline in ${OUT}\n  next: node e2e/demo-video/compose.cjs ${OUT} docs/demo/navnet-group-ride.mp4`);
  capSock.close();
  RIDERS.forEach((r) => r.sock?.close());
  await Promise.all([capBrowser.close(), phoneBrowser.close()]);
}

main()
  .then(() => {
    stopAll();
    process.exit(0);
  })
  .catch((e) => {
    console.error(e);
    stopAll();
    process.exit(2);
  });
