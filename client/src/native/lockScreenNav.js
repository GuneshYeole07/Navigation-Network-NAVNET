import { useEffect, useRef } from "react";
import { LocalNotifications } from "@capacitor/local-notifications";
import { LiveActivity, platform } from "./platform";
import { turnText } from "../utils/geo";
import { formatClock, formatDistance } from "../utils/format";

const NOTIFICATION_ID = 4711;
const CHANNEL = "navnet-navigation";
const MIN_GAP_MS = 3000;
/** How long "You've arrived" stays on the iPhone lock screen. */
export const ARRIVED_LINGER_S = 10 * 60;
let channelReady = null;

function ensureChannel() {
  channelReady ??= (async () => {
    const perm = await LocalNotifications.checkPermissions();
    if (perm.display !== "granted") await LocalNotifications.requestPermissions();
    await LocalNotifications.createChannel({
      id: CHANNEL,
      name: "Ride navigation",
      description: "Next turn, distance and arrival time on your lock screen",
      importance: 3,
      visibility: 1, // show the full text on the lock screen
      vibration: false,
      lights: false,
    });
  })().catch(() => {
    channelReady = null;
  });
  return channelReady;
}

/** SF Symbol for a turn on the iPhone lock screen: the same pictures as the ride screen's top strip. */
export function turnSymbol(t) {
  if (t.type === "uturn") return "arrow.uturn.left";
  if (t.type === "roundabout") return "arrow.triangle.turn.up.right.circle";
  if (t.type === "merge") return "arrow.triangle.merge";
  if (t.type === "fork" && !t.side) return "arrow.triangle.branch";
  if (t.side !== "left" && t.side !== "right") return "arrow.up";
  return t.type === "turn" || t.type === "sharp" ? `arrow.turn.up.${t.side}` : `arrow.up.${t.side}`;
}

/**
 * Same wording as the green strip at the top of the ride screen. `symbol` and `short` are for the
 * iPhone Live Activity: its picture, and the few characters that fit in the Dynamic Island.
 */
export function describeNav(nav, trip) {
  if (!nav) return null;
  const dest = trip.destination?.name?.split(",")[0] || "destination";
  let title, symbol, short;
  if (nav.arrived) {
    title = `You've arrived at ${dest}`;
    symbol = "flag.checkered";
    short = "Arrived";
  } else if (nav.offRoute) {
    title = `Off route by ${formatDistance(nav.offRouteBy)} · head back to the route`;
    symbol = "exclamationmark.triangle.fill";
    short = "Off route";
  } else if (nav.nextTurn && nav.nextTurn.distance < 3000) {
    short = formatDistance(Math.round(nav.nextTurn.distance / 10) * 10);
    title = `${turnText(nav.nextTurn)} in ${short}`;
    symbol = turnSymbol(nav.nextTurn);
  } else if (nav.nextCheckpoint) {
    short = formatDistance(nav.nextCheckpoint.distance);
    title = `${short} to ${nav.nextCheckpoint.name}`;
    symbol = "arrow.up";
  } else {
    title = `Continue to ${dest}`;
    symbol = "arrow.up";
    short = formatDistance(nav.remaining);
  }
  const parts = nav.arrived ? [trip.name] : [`${formatDistance(nav.remaining)} to go`, `arrive ${formatClock(nav.eta)}`];
  if (!nav.arrived && nav.nextCheckpoint && !title.includes(nav.nextCheckpoint.name)) parts.push(`then ${nav.nextCheckpoint.name}`);
  return { title, body: parts.join(" · "), symbol, short, arrived: !!nav.arrived };
}

/**
 * Sends lock-screen updates at most every 3 s and only when the words change. The latest words
 * always go out, if need be when the 3 s are up; arrival goes out at once. `set(null)` takes it
 * off the lock screen.
 */
export function lockScreenUpdater(target, gap = MIN_GAP_MS) {
  let sent = "";
  let sentAt = 0;
  let timer = null;
  return {
    set(state) {
      clearTimeout(timer);
      timer = null;
      if (!state) {
        if (sent) target.clear();
        sent = "";
        sentAt = 0;
        return;
      }
      const text = [state.title, state.body, state.symbol, state.short].join("|");
      if (text === sent) return;
      const send = () => {
        timer = null;
        sent = text;
        sentAt = Date.now();
        target.show(state);
      };
      const wait = state.arrived || !sent ? 0 : sentAt + gap - Date.now();
      if (wait > 0) timer = setTimeout(send, wait);
      else send();
    },
  };
}

/** Android: one ongoing notification, replaced in place. */
const androidLockScreen = {
  show: ({ title, body }) =>
    ensureChannel().then(() =>
      LocalNotifications.schedule({
        notifications: [{ id: NOTIFICATION_ID, title, body, largeBody: body, channelId: CHANNEL, ongoing: true, autoCancel: false, smallIcon: "ic_stat_navnet", iconColor: "#0E6B4F" }],
      }).catch(() => {}),
    ),
  clear: () => LocalNotifications.cancel({ notifications: [{ id: NOTIFICATION_ID }] }).catch(() => {}),
};

/**
 * iPhone: a Live Activity on the lock screen and in the Dynamic Island (iOS 16.2+), drawn by the
 * app's NavNetWidget extension. Calls go one at a time, so an "end" can't overtake the "show"
 * before it. On arrival it ends, leaving "You've arrived" up for a while.
 */
let liveQueue = Promise.resolve();
const inTurn = (call) => (liveQueue = liveQueue.then(call).catch(() => {}));
export const iosLockScreen = {
  show: (state) => inTurn(() => (state.arrived ? LiveActivity.end({ ...state, dismissAfterSeconds: ARRIVED_LINGER_S }) : LiveActivity.show(state))),
  clear: () => inTurn(() => LiveActivity.end({})),
};

const lockScreen = platform === "android" ? androidLockScreen : platform === "ios" ? iosLockScreen : null;

/**
 * Keeps the next turn on the lock screen while riding, like Google Maps: an ongoing notification
 * in the Android app, a Live Activity on iPhone. Nothing in the browser.
 */
export function useLockScreenNav({ nav, trip, active, extra }) {
  const updater = useRef(null);
  updater.current ??= lockScreen && lockScreenUpdater(lockScreen);
  const info = active && trip ? describeNav(nav, trip) : null;
  const title = info?.title;
  const body = info && extra ? `${extra} · ${info.body}` : info?.body;
  const { symbol, short, arrived } = info ?? {};
  const tripName = trip?.name;

  useEffect(() => {
    updater.current?.set(title ? { tripName, title, body, symbol, short, arrived } : null);
  }, [tripName, title, body, symbol, short, arrived]);

  // Take it off the lock screen when leaving the ride screen (on iPhone, "You've arrived" stays a while).
  useEffect(() => () => updater.current?.set(null), []);
}
