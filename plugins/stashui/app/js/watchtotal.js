// The total watch time (Statistics). Stash keeps the watch time on the scene, so deleting a scene would take its
// hours out of the total. Stash UI therefore notes the seconds of every watched scene in its plugin settings and
// keeps those of scenes that are gone: total = what Stash has now + what the deleted scenes had.
import { gql, pluginConfig, setPluginConfig } from "./api.js";

const KEY = "watchTotal"; // { since: ms of the first play, gone: seconds, s: { scene id: seconds } }

let chain = Promise.resolve(); // one read-change-write at a time
const queued = (fn) => {
  const run = chain.then(fn);
  chain = run.catch(() => {});
  return run;
};

async function load() {
  let cfg = await pluginConfig("stashui");
  if (!Object.keys(cfg).length) {
    // an empty answer by mistake would start the note over and lose the deleted scenes' hours – ask again
    await new Promise((r) => setTimeout(r, 1500));
    cfg = await pluginConfig("stashui");
  }
  let v = null;
  try {
    v = JSON.parse(cfg[KEY] || "null");
  } catch (e) { /* starts over */ }
  return { raw: cfg[KEY] || "", since: (v && v.since) || 0, gone: (v && v.gone) || 0, s: (v && v.s) || {} };
}
async function save(n) {
  const raw = JSON.stringify({ since: n.since, gone: n.gone, s: n.s });
  if (raw !== n.raw) await setPluginConfig("stashui", { [KEY]: raw });
}

// Brings the note up to date. firstPlay (ms, optional): the earliest play the caller knows of.
export function syncWatch(firstPlay) {
  return queued(async () => {
    const [d, n] = await Promise.all([
      // raw: hidden folders count too
      gql(`query WatchTotal { findScenes(filter: { per_page: -1 }, scene_filter: { play_duration: { value: 0, modifier: GREATER_THAN } }) { scenes { id play_duration } } }`, undefined, { raw: true, heavy: true }),
      load(),
    ]);
    const now = {};
    for (const x of d.findScenes.scenes) now[x.id] = Math.round(x.play_duration || 0);
    const have = Object.values(now).reduce((a, b) => a + b, 0);
    // Nothing at all while many were noted: more likely another or an empty database than everything deleted
    if (!Object.keys(now).length && Object.keys(n.s).length > 5) return { total: n.gone, gone: n.gone, since: n.since };
    for (const [id, sec] of Object.entries(n.s)) if (!(id in now)) n.gone += sec;
    n.s = now;
    if (firstPlay && (!n.since || firstPlay < n.since)) n.since = firstPlay;
    await save(n);
    return { total: have + n.gone, gone: n.gone, since: n.since };
  });
}

// Before scenes are deleted: note their latest watch time, so nothing watched since the last visit is lost.
export function noteScenes(ids) {
  return queued(async () => {
    const d = await gql(`query WatchNote($ids: [ID!]) { findScenes(ids: $ids) { scenes { id play_duration } } }`, { ids }, { raw: true });
    const n = await load();
    for (const x of d.findScenes.scenes) if (x.play_duration > 0) n.s[x.id] = Math.round(x.play_duration);
    await save(n);
  });
}
