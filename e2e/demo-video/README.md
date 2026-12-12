# Real-time group ride video

Records [`docs/demo/navnet-group-ride.mp4`](../../docs/demo/navnet-group-ride.mp4): six riders on a real road route through Pune's old city (Shaniwar Wada → Shivaji Road → Laxmi Road), in real time, with one rider's phone and the captain's live map side by side.

## What's real and what's simulated

**Real:** the NavNet API, database and web app (the same web code that goes into the Android APK), OpenFreeMap tiles of Pune, and the road route (OSRM, through NavNet's own `/api/geo/route`). Every alert, toast and banner in the video comes from the app itself.

**Simulated:** the riders. Their GPS positions are generated along the route (slower through corners, keeping a gap to the rider in front).
- Diya's phone is the app in Chromium with Capacitor's Android bridge and a stand-in for the Java side that feeds GPS fixes.
- The other five riders are Socket.IO clients that report every 3 s, as the app does.
- The red light that holds Ishaan is scripted. He moves off 4 s after the captain's gap alert.
- The captain's taps (zoom, pan, Broadcast) are scripted too.

## What happens

1. Ishaan stops at the signal at Ganpati Chowk. The group rides on along Laxmi Road.
2. When he is more than 400 m behind (the trip's `gapAlertMeters`), the server raises a gap alert on the captain's screen.
3. The captain broadcasts "Slow down, keep the group together". It shows as a banner on Diya's phone, and the group eases off.
4. Ishaan catches up. Once the spread is under half the alert distance, the server tells the captain "Group is back together".
5. The captain zooms out to the whole route. Recording stops 13 s after the regroup.

## Run it

You need:
- Postgres, with the server's `.env` set up and migrations applied. `ADMIN_SIGNUP_CODE` falls back to `NAVNET-ADMIN-2026`.
- `npm run install:all`.
- Node Playwright: `npm install --no-save playwright && npx playwright install chromium`.
- ffmpeg with libx264, and fontconfig (`fc-match`). The Inter font is used if installed.
- Internet access to `tiles.openfreemap.org` and to your `OSRM_URL` (default `router.project-osrm.org`).
- Nothing else on ports 5000 and 5173, so stop `npm run dev` first.

```bash
node e2e/demo-video/record.cjs /tmp/ride        # about 3 min: starts the API and web app, rides, records
node e2e/demo-video/compose.cjs /tmp/ride docs/demo/navnet-group-ride.mp4
```

`record.cjs` saves JPEG frames of both screens (Chrome's screencast, with timestamps) and `timeline.json` (when each event happened). `compose.cjs` turns them into a 1920×1080, 30 fps MP4 with the labels, a live India-time clock, and captions timed from `timeline.json`. Times in the app are India time too: the browsers run in `Asia/Kolkata`.

Options (environment variables):
- `RIDE_S`, for `record.cjs`: the most seconds to record. Default 170.
- `CRF` and `PRESET`, for `compose.cjs`: x264 quality and speed. Defaults are 21 and `slow`. The committed video used `CRF=28` (16 MB).
- `SKIP` and `LIMIT`, for `compose.cjs`: render only part of the recording for a quick check, e.g. `SKIP=60 LIMIT=20 PRESET=veryfast`.

Maps render with software WebGL. On a 4-core machine the phone records at about 17 fps. The captain's map records at about 9 fps, because it only repaints when something changes. `compose.cjs` fills in the frames to 30 fps.
