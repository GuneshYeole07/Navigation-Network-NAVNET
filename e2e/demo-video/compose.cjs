// Puts the two recordings side by side in a 1920x1080 MP4: rider's phone on the left, captain's
// live map on the right, a live IST clock, and captions timed to what happened in the ride.
//
// usage: node e2e/demo-video/compose.cjs <runDir> <out.mp4>     (after record.cjs; see README.md)
// Options (env): CRF (default 21; higher = smaller file), PRESET (x264, default slow),
// SKIP / LIMIT (render only LIMIT seconds starting SKIP seconds in, for quick checks).
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { chromium } = require("playwright");

const run = path.resolve(process.argv[2]);
const out = path.resolve(process.argv[3]);
const tl = JSON.parse(fs.readFileSync(path.join(run, "timeline.json"), "utf8"));
const SKIP = Number(process.env.SKIP || 0); // quick checks: start this many seconds in…
const start = tl.t0 / 1000 + SKIP;
const end = Math.min(tl.t1 / 1000 - 0.05, process.env.LIMIT ? start + Number(process.env.LIMIT) : Infinity); // …for LIMIT s
const DUR = end - start;
const REC = tl.t1 / 1000 - 0.05 - tl.t0 / 1000; // length of the whole recording
const ev = (type) => tl.events.find((e) => e.type === type)?.t;
const W = 1920;
const H = 1080;
const PHONE = { x: 40, y: 64, w: 444, h: 960 };
const CAP = { x: 524, y: 64, w: 1356, h: 960 };

// ── Each recording as a constant-frame-rate clip over the same time window ──
function concatList(pane) {
  const frames = JSON.parse(fs.readFileSync(path.join(run, pane, "frames.json"), "utf8"));
  let i0 = 0;
  for (let i = 0; i < frames.length; i++) if (frames[i][1] <= start) i0 = i;
  const sel = frames.slice(i0).filter((f) => f[1] < end);
  const lines = ["ffconcat version 1.0"];
  sel.forEach(([file, t], i) => {
    const from = Math.max(start, t);
    const to = i + 1 < sel.length ? sel[i + 1][1] : end;
    lines.push(`file '${file}'`, `duration ${Math.max(0.001, to - from).toFixed(4)}`);
  });
  lines.push(`file '${sel[sel.length - 1][0]}'`);
  const list = path.join(run, pane, "list.ffconcat");
  fs.writeFileSync(list, lines.join("\n") + "\n");
  return list;
}

// ── Captions, from the ride's own events ──
const tStop = ev("ishaan-stopped") ?? 25;
const tAlert = ev("alert:GAP");
const tCast = ev("broadcast-sent");
const tGo = ev("ishaan-go");
const tTogether = ev("group-together");
const tWhole = ev("captain-whole-route");
const caps = [];
// Event times are from the start of the recording; captions are placed on this render's timeline.
const cap = (a, b, html) => {
  if (a == null || b == null || Number.isNaN(a) || Number.isNaN(b)) return;
  [a, b] = [Math.max(0, a - SKIP), Math.min(DUR, b - SKIP)];
  if (b - a > 1) caps.push({ a, b, html });
};
cap(0.6, Math.min(tStop, tWhole ?? Infinity), "Six riders on one route through Pune's old city — every phone shares its position live");
cap(tStop, tAlert ?? tGo, "Ishaan is held at the red light at Ganpati Chowk — the group rides on along Laxmi Road");
cap(tAlert, tCast ?? tAlert + 6, "The gap passes 400 m — the captain gets a <b>gap alert</b> straight away");
cap(tCast, tCast + 9, "Captain taps <b>Broadcast</b>: “Slow down, keep the group together” pops up on every rider's map");
cap(tCast + 9, tTogether, "Light turns green — Ishaan catches up while the group eases off");
cap(tTogether, tWhole ?? REC, "Group back together — NavNet tells the captain automatically");
cap(tWhole, REC - 0.3, "Captain zooms out to the whole route: Shaniwar Wada → Laxmi Road → Deccan");

const FONT = "font-family: Inter, 'DejaVu Sans', sans-serif;";
const page = (body, bg = "transparent") =>
  `<!doctype html><html><head><meta charset="utf-8"><style>
  *{box-sizing:border-box} html,body{margin:0;width:${W}px;height:${H}px;background:${bg};overflow:hidden;${FONT}color:#eef5f1}
  .abs{position:absolute}
  </style></head><body>${body}</body></html>`;

const backgroundHtml = page(
  `<div class="abs" style="inset:0;background:radial-gradient(1100px 650px at 72% 18%, #173a2d 0%, rgba(12,20,17,0) 70%), radial-gradient(700px 600px at 8% 90%, #12261f 0%, rgba(12,20,17,0) 70%)"></div>`,
  "#0b1310",
);
const frameHtml = page(`
  <div class="abs" style="left:${PHONE.x - 12}px;top:${PHONE.y - 12}px;width:${PHONE.w + 24}px;height:${PHONE.h + 24}px;border:12px solid #050807;border-radius:50px;box-shadow:0 0 0 2px #2f3d37, 0 24px 70px rgba(0,0,0,.55)"></div>
  <div class="abs" style="left:${CAP.x - 4}px;top:${CAP.y - 4}px;width:${CAP.w + 8}px;height:${CAP.h + 8}px;border:4px solid #050807;border-radius:16px;box-shadow:0 0 0 1px #2f3d37, 0 24px 70px rgba(0,0,0,.5)"></div>
  <div class="abs" style="left:${PHONE.x + 4}px;top:18px;font-size:23px;font-weight:650">Diya's phone <span style="color:#9db4aa;font-weight:500">· rider</span></div>
  <div class="abs" style="left:${CAP.x + 2}px;top:18px;font-size:23px;font-weight:650">Captain's live map <span style="color:#9db4aa;font-weight:500">· NavNet monitor, real map of Pune</span></div>
  <div class="abs" style="right:${W - (CAP.x + CAP.w) + 168}px;top:18px;font-size:23px;font-weight:650;letter-spacing:.2px"><span style="color:#ff4d4d">●</span> LIVE <span style="color:#9db4aa;font-weight:500">· real time, not sped up ·</span></div>
`);
const captionHtml = (html) =>
  page(`<div class="abs" style="left:0;right:0;top:${CAP.y + CAP.h + 8}px;height:${H - CAP.y - CAP.h - 8}px;display:flex;align-items:center;justify-content:center">
    <div style="font-size:26px;font-weight:500;letter-spacing:.1px;color:#f3f8f5"><span style="color:#f2b705;margin-right:12px">▸</span>${html}</div></div>`);

async function renderPngs() {
  const browser = await chromium.launch();
  const p = await browser.newPage({ viewport: { width: W, height: H } });
  const shot = async (html, file, transparent) => {
    await p.setContent(html);
    await p.evaluate(() => document.fonts.ready);
    await p.screenshot({ path: file, omitBackground: transparent });
  };
  await shot(backgroundHtml, path.join(run, "bg.png"), false);
  await shot(frameHtml, path.join(run, "frame.png"), true);
  for (const [i, c] of caps.entries()) await shot(captionHtml(c.html), path.join(run, `cap${i}.png`), true);
  await browser.close();
}

async function main() {
  await renderPngs();
  const phoneList = concatList("phone");
  const capList = concatList("captain");
  const inputs = ["-loop", "1", "-framerate", "30", "-t", DUR.toFixed(3), "-i", path.join(run, "bg.png")];
  inputs.push("-f", "concat", "-safe", "0", "-i", phoneList);
  inputs.push("-f", "concat", "-safe", "0", "-i", capList);
  inputs.push("-loop", "1", "-framerate", "30", "-t", DUR.toFixed(3), "-i", path.join(run, "frame.png"));
  caps.forEach((c, i) => inputs.push("-loop", "1", "-framerate", "30", "-t", (c.b - c.a).toFixed(3), "-i", path.join(run, `cap${i}.png`)));

  const ist = Math.floor(start + 19800); // seconds since epoch, shifted so gmtime prints India time
  const fontFile = execFileSync("fc-match", ["-f", "%{file}", "Inter:style=SemiBold"]).toString().trim(); // any sans if Inter isn't installed
  const f = [];
  f.push(`[1:v]fps=30,scale=${PHONE.w}:${PHONE.h}:flags=lanczos,setsar=1[ph]`);
  f.push(`[2:v]fps=30,scale=${CAP.w}:${CAP.h}:flags=lanczos,setsar=1[cp]`);
  f.push(`[0:v][ph]overlay=${PHONE.x}:${PHONE.y}:shortest=1[a]`);
  f.push(`[a][cp]overlay=${CAP.x}:${CAP.y}[b]`);
  f.push(`[b][3:v]overlay=0:0[c0]`);
  let lastLabel = "c0";
  caps.forEach((c, i) => {
    const d = c.b - c.a;
    f.push(`[${4 + i}:v]format=rgba,fade=t=in:st=0:d=0.35:alpha=1,fade=t=out:st=${Math.max(0, d - 0.35).toFixed(3)}:d=0.35:alpha=1,setpts=PTS-STARTPTS+${c.a.toFixed(3)}/TB[k${i}]`);
    f.push(`[${lastLabel}][k${i}]overlay=0:0:eof_action=pass[c${i + 1}]`);
    lastLabel = `c${i + 1}`;
  });
  f.push(
    `[${lastLabel}]drawtext=fontfile='${fontFile}':fontsize=23:fontcolor=0xeef5f1:x=${CAP.x + CAP.w}-tw-2:y=18+(23-th)/2+1:text='%{pts\\:gmtime\\:${ist}\\:%H\\\\\\:%M\\\\\\:%S} IST',fade=t=in:st=0:d=0.6,fade=t=out:st=${(DUR - 0.8).toFixed(3)}:d=0.8,format=yuv420p[v]`,
  );
  const script = path.join(run, "filter.txt");
  fs.writeFileSync(script, f.join(";\n"));
  const args = ["-y", "-loglevel", "error", "-stats", ...inputs, "-filter_complex_script", script, "-map", "[v]", "-t", DUR.toFixed(3), "-r", "30", "-c:v", "libx264", "-preset", process.env.PRESET || "slow", "-crf", process.env.CRF || "21", "-tune", "film", "-movflags", "+faststart", out];
  console.log(`captions: ${caps.map((c) => `${c.a.toFixed(1)}–${c.b.toFixed(1)}`).join(", ")}; ${DUR.toFixed(1)} s`);
  execFileSync("ffmpeg", args, { stdio: "inherit" });
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
