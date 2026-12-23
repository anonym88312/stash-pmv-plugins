// Time spent in Stash UI (Statistics → "Time in Stash UI").
// Counted while the page is visible and in use: something was done in the last few minutes, or a video / sound plays.
// The seconds are collected per day in this browser and added to the plugin settings every few minutes, so all devices
// count into the same total. Before the first count there is nothing measured: that time is estimated once from the
// play and O history (events less than half an hour apart are one visit).
import { gql, pluginConfig, setPluginConfig } from "./api.js";

const KEY = "usage"; // plugin setting: { since: ms, days: { "2026-12-24": s }, old: { day: s } }
const PENDING = "kbUsage.pending"; // this browser, not sent yet: { day: s }   (no "stashui." – not part of the settings backup)
const SINCE = "kbUsage.since";
const STAMP = "kbUsage.stamp"; // when a tab last counted – two visible windows don't count twice
const TICK = 5000;
const IDLE = 3 * 60e3; // no input for this long: away …
const WATCHING = 90 * 60e3; // … unless something plays (but not all night)
const SEND = 300; // s

const dayKey = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const read = (k, d) => {
  try {
    return JSON.parse(localStorage.getItem(k)) ?? d;
  } catch (e) {
    return d;
  }
};
const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);

let lastInput = Date.now();
let timer = 0;

// A film in the player counts even muted; a muted preview that loops in a list doesn't
const playing = () => [...document.querySelectorAll("video, audio")].some((v) => !v.paused && !v.ended && ((!v.muted && v.volume > 0) || v.closest(".kb-stage")));

export function tick(now = Date.now()) {
  if (document.visibilityState !== "visible") return;
  const quiet = now - lastInput;
  if (quiet > IDLE && !(quiet <= WATCHING && playing())) return;
  const add = Math.min(TICK, Math.max(0, now - read(STAMP, 0))) / 1000;
  if (!add) return;
  const p = read(PENDING, {});
  const day = dayKey(now);
  p[day] = Math.round(((p[day] || 0) + add) * 10) / 10;
  localStorage.setItem(PENDING, JSON.stringify(p));
  localStorage.setItem(STAMP, String(now));
  if (sum(p) >= SEND) flush().catch(() => {});
}

export function startUsage() {
  if (timer) return;
  if (!read(SINCE, 0)) localStorage.setItem(SINCE, String(Date.now()));
  const seen = () => (lastInput = Date.now());
  for (const e of ["pointermove", "pointerdown", "keydown", "wheel", "touchstart", "scroll", "hashchange"]) window.addEventListener(e, seen, { capture: true, passive: true });
  timer = setInterval(tick, TICK);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") seen();
    else if (sum(read(PENDING, {})) >= 30) flush().catch(() => {});
  });
  setTimeout(() => flush().catch(() => {}), 8000); // fixes the start date and the estimate early
}

async function load() {
  let cfg = await pluginConfig("stashui");
  if (!Object.keys(cfg).length) {
    // an empty answer by mistake would start the count over – ask again
    await new Promise((r) => setTimeout(r, 1500));
    cfg = await pluginConfig("stashui");
  }
  try {
    return JSON.parse(cfg[KEY] || "null") || {};
  } catch (e) {
    return {};
  }
}

// What the history says about the time before the count began
async function estimate(until) {
  const d = await gql(
    `query UsageHistory { findScenes(filter: { per_page: -1 }, scene_filter: { play_count: { value: 0, modifier: GREATER_THAN }, OR: { o_counter: { value: 0, modifier: GREATER_THAN } } }) { scenes { play_duration play_history o_history } } }`,
    undefined,
    { raw: true, heavy: true }
  );
  const ev = []; // [start, end]
  for (const s of d.findScenes.scenes) {
    const plays = s.play_history || [];
    const len = plays.length ? Math.min(7200, (s.play_duration || 0) / plays.length) * 1000 : 0;
    for (const x of plays) ev.push([Date.parse(x), Date.parse(x) + len]);
    for (const x of s.o_history || []) ev.push([Date.parse(x), Date.parse(x)]);
  }
  ev.sort((a, b) => a[0] - b[0]);
  const old = {};
  let from = 0;
  let to = 0;
  const close = () => {
    if (to > from) old[dayKey(from)] = Math.round((old[dayKey(from)] || 0) + (to - from) / 1000);
  };
  for (const [a, b] of ev) {
    if (!a || a >= until) continue;
    if (a - to > 30 * 60e3) {
      close();
      from = a;
      to = a;
    }
    to = Math.max(to, Math.min(b, until));
  }
  close();
  return old;
}

let chain = Promise.resolve();
async function send() {
  const data = await load();
  const sent = read(PENDING, {});
  const before = JSON.stringify(data);
  if (!data.since) data.since = read(SINCE, Date.now());
  if (!data.old) data.old = await estimate(data.since).catch(() => undefined); // tried again next time
  data.days = data.days || {};
  for (const [day, s] of Object.entries(sent)) data.days[day] = Math.round((data.days[day] || 0) + s);
  if (JSON.stringify(data) !== before) await setPluginConfig("stashui", { [KEY]: JSON.stringify(data) });
  // take off what was sent – more may have been counted meanwhile
  const p = read(PENDING, {});
  for (const [day, s] of Object.entries(sent)) {
    p[day] = Math.round((p[day] - s) * 10) / 10;
    if (!(p[day] > 0)) delete p[day];
  }
  localStorage.setItem(PENDING, JSON.stringify(p));
  return data;
}
// Adds what this browser has counted to the shared total (one at a time, also across tabs where the browser can)
export function flush() {
  const run = chain.then(() => (navigator.locks ? navigator.locks.request("kbUsage", send) : send()));
  chain = run.catch(() => {});
  return run;
}
