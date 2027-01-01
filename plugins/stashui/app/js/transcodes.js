// Transcodes – what the page (views/transcodes.js) and the section in the player's info bar (views/transcodepanel.js) share:
// which files a browser can't play and what they need, how long that takes, and the calls to the backend (transcodes.py).
// A transcode is an MP4 in Stash's generated folder that Stash plays instead of the file. A run is one Stash job.

import { store } from "./ui.js";
import { t, locale } from "./i18n.js";
import { gql } from "./api.js";
import { runBackend } from "./interactive.js";
import { pokeJobs } from "./jobs.js";

// ---------- What a browser plays (transcodes.py decides the same way: tc_ffmpeg.py, classify) ----------
const VIDEO_OK = {
  mp4: ["h264"],
  webm: ["vp8", "vp9", "av1"],
  matroska: ["h264", "vp8", "vp9", "av1"],
};
const AUDIO_OK = {
  mp4: ["aac", "mp3"],
  webm: ["vorbis", "opus"],
  matroska: ["aac", "mp3", "vorbis", "opus"],
};

const extOf = (path) => {
  const m = /\.[^./\\]+$/.exec(path);
  return m ? m[0].toLowerCase() : "";
};

/** A stash `format` (its own name or ffprobe's) → mp4, mov, webm, matroska, avi, asf, flv, mpegts … */
export function containerKind(format, path = "") {
  const names = new Set(
    (format ?? "")
      .toLowerCase()
      .split(",")
      .map((n) => n.trim())
      .filter(Boolean),
  );
  const has = (...n) => n.some((x) => names.has(x));
  const ext = extOf(path);
  if (has("matroska", "webm", "mkv")) return ext === ".webm" ? "webm" : "matroska";
  if (has("mp4", "m4v", "mov", "m4a", "3gp")) return ext === ".mov" ? "mov" : "mp4";
  if (has("asf", "wmv")) return "asf";
  if (has("mpegts", "mpegtsraw", "ts")) return "mpegts";
  for (const n of ["avi", "flv", "ogg", "mpeg", "rm"]) if (names.has(n)) return n;
  return [...names].sort()[0] || "unknown";
}

export function classify(
  video,
  audio,
  format,
  path = "",
  hevcOk = false,
) {
  const v = (video ?? "").toLowerCase();
  const a = (audio ?? "").toLowerCase();
  if (!v) return "unknown";
  const kind = containerKind(format, path);
  const hevc = hevcOk ? ["hevc"] : [];
  if (kind in VIDEO_OK) {
    const videoOk = [...VIDEO_OK[kind], ...(kind === "mp4" || kind === "matroska" ? hevc : [])];
    if (!videoOk.includes(v)) return "video";
    if (a && !AUDIO_OK[kind].includes(a)) return "audio";
    return "ok";
  }
  // a container no browser plays (avi, wmv, flv, ts, mov): a remux when the codecs fit an mp4
  if (![...VIDEO_OK.mp4, ...hevc].includes(v)) return "video";
  if (a && !AUDIO_OK.mp4.includes(a)) return "audio";
  return "container";
}

export const CATEGORIES = {
  container: {
    label: "Remux",
    mode: "remux",
    hint: "The video and sound are fine, only the container (AVI, WMV, MOV, …) isn't. They are copied into an MP4: seconds per file, no quality loss.",
  },
  audio: {
    label: "Audio",
    mode: "audio",
    hint: "The video plays, the sound (AC3, DTS, WMA, …) doesn't. The video is copied and only the sound is re-encoded to AAC: quick.",
  },
  video: {
    label: "Re-encode",
    mode: "encode",
    hint: "The video codec (MPEG-4, HEVC, WMV, VP9 in MP4, …) isn't played by the browser. The video is re-encoded to H.264: the slow one.",
  },
  ok: { label: "Plays", mode: null, hint: "Plays in a browser as it is." },
  unknown: { label: "Unknown", mode: null, hint: "Stash has no codec information for this file yet (scan it again)." },
};

/** The transcode kinds in the order they cost. */
export const REASONS = ["container", "audio", "video"];

const CODEC_NAMES = {
  h264: "H.264",
  hevc: "HEVC",
  h265: "HEVC",
  vp8: "VP8",
  vp9: "VP9",
  av1: "AV1",
  mpeg4: "MPEG-4",
  mpeg2video: "MPEG-2",
  mpeg1video: "MPEG-1",
  msmpeg4v3: "MS-MPEG4",
  wmv3: "WMV3",
  wmv2: "WMV2",
  wmv1: "WMV1",
  vc1: "VC-1",
  aac: "AAC",
  mp3: "MP3",
  ac3: "AC3",
  eac3: "E-AC3",
  dts: "DTS",
  opus: "Opus",
  vorbis: "Vorbis",
  flac: "FLAC",
  wmav2: "WMA",
  pcm_s16le: "PCM",
};

export const codecName = (codec) =>
  codec ? (CODEC_NAMES[codec.toLowerCase()] ?? codec.toUpperCase()) : "—";

const CONTAINER_NAMES = {
  mp4: "MP4",
  mov: "MOV",
  webm: "WebM",
  matroska: "MKV",
  avi: "AVI",
  asf: "WMV/ASF",
  flv: "FLV",
  mpegts: "MPEG-TS",
  mpeg: "MPEG",
  ogg: "Ogg",
  unknown: "—",
};

export const containerName = (kind) => CONTAINER_NAMES[kind] ?? kind.toUpperCase();

// ---------- Numbers ----------
export function bytes(n, digits = 1) {
  if (n == null || !isFinite(n)) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = Math.abs(n);
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const text = i === 0 || v >= 100 ? v.toFixed(0) : v.toFixed(digits);
  return `${n < 0 ? "-" : ""}${text} ${units[i]}`;
}

/** 3725 → "1:02:05", 65 → "1:05" */
export function clock(seconds) {
  if (seconds == null || !isFinite(seconds) || seconds < 0) return "—";
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const two = (n) => String(n).padStart(2, "0");
  return h ? `${h}:${two(m)}:${two(sec)}` : `${m}:${two(sec)}`;
}

/** 3725 → "1 h 2 min", 125 → "2 min 5 s", 40 → "40 s" */
export function span(seconds) {
  if (seconds == null || !isFinite(seconds) || seconds < 0) return "—";
  const s = Math.round(seconds);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 && m < 10 ? `${m} min ${s % 60} s` : `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} d ${h % 24} h` : `${d} d`;
}

export const speed = (x) => (x && x > 0 ? `${x >= 10 ? x.toFixed(0) : x.toFixed(1)}×` : "—");

export const percent = (fraction) => `${Math.max(0, Math.min(100, Math.round(fraction * 100)))}%`;

/** "5 min ago", "2 h ago", "3 d ago" from epoch seconds. */
export function ago(epochSeconds, now = Date.now() / 1000) {
  if (!epochSeconds) return "—";
  const d = Math.max(0, now - epochSeconds);
  if (d < 45) return t("just now");
  if (d < 3600) return t("{n} min ago", { n: Math.round(d / 60) });
  if (d < 86400) return t("{n} h ago", { n: Math.round(d / 3600) });
  if (d < 86400 * 60) return t("{n} d ago", { n: Math.round(d / 86400) });
  return new Date(epochSeconds * 1000).toLocaleDateString(locale());
}

/** "1920×1080" or "" */
export const resolution = (w, h) => (w && h ? `${w}×${h}` : "");

/** Output as a change against the source: "−35%" / "+8%". */
export function change(from, to) {
  if (!from || to == null) return "";
  const p = Math.round((to / from - 1) * 100);
  return p === 0 ? "±0%" : `${p < 0 ? "−" : "+"}${Math.abs(p)}%`;
}

// ---------- The library: one row per scene ----------
const baseName = (path) => path.split(/[\\/]/).pop() ?? path;

/** The checksum stash names the transcode after: its oshash or md5, as configured. */
export function hashOf(file, algorithm) {
  const want = algorithm.toUpperCase() === "MD5" ? "md5" : "oshash";
  return file?.fingerprints?.find((f) => f.type === want)?.value || null;
}

export function buildRows(
  scenes,
  algorithm,
  hevcOk,
  transcodes,
) {
  const byHash = new Map(transcodes.map((x) => [x.hash.toLowerCase(), x]));
  const rows = [];
  for (const scene of scenes) {
    const f = scene.files[0];
    if (!f) continue;
    const hash = hashOf(f, algorithm);
    rows.push({
      id: scene.id,
      title: scene.title || baseName(f.path),
      studio: scene.studio?.name ?? "",
      path: f.path,
      size: f.size ?? 0,
      duration: f.duration ?? 0,
      width: f.width ?? 0,
      height: f.height ?? 0,
      vcodec: (f.video_codec ?? "").toLowerCase(),
      acodec: (f.audio_codec ?? "").toLowerCase(),
      format: f.format ?? "",
      container: containerKind(f.format, f.path),
      hash,
      category: classify(f.video_codec, f.audio_codec, f.format, f.path, hevcOk),
      transcode: (hash && byHash.get(hash.toLowerCase())) || null,
    });
  }
  return rows;
}

export const statusOf = (row) =>
  row.transcode ? "done" : row.category === "ok" ? "ok" : row.category === "unknown" ? "unknown" : "needs";

export const DEFAULT_FILTER = { q: "", status: "needs", reason: "all", codec: "", container: "", sort: "path", dir: "asc" };

const terms = (q) => q.toLowerCase().split(/\s+/).filter(Boolean);

export function applyFilter(rows, f) {
  const words = terms(f.q);
  const out = rows.filter((r) => {
    const status = statusOf(r);
    if (f.status === "needs" && status !== "needs") return false;
    if (f.status === "done" && status !== "done") return false;
    if (f.status === "ok" && status !== "ok") return false;
    if (f.reason !== "all" && r.category !== f.reason) return false;
    if (f.codec && r.vcodec !== f.codec) return false;
    if (f.container && r.container !== f.container) return false;
    if (words.length) {
      const hay = `${r.title}\n${r.path}\n${r.studio}`.toLowerCase();
      if (!words.every((w) => hay.includes(w))) return false;
    }
    return true;
  });
  return sortRows(out, f.sort, f.dir);
}

const COST = { container: 0, audio: 1, video: 2, ok: 3, unknown: 4 };

export function sortRows(rows, key, dir) {
  const sign = dir === "asc" ? 1 : -1;
  const value = (r) => {
    switch (key) {
      case "title":
        return r.title.toLowerCase();
      case "size":
        return r.size;
      case "duration":
        return r.duration;
      case "height":
        return r.height;
      case "reason":
        return COST[r.category];
      case "transcode":
        return r.transcode?.size ?? -1;
      default:
        return r.path.toLowerCase();
    }
  };
  return [...rows].sort((a, b) => {
    const x = value(a);
    const y = value(b);
    const c = x < y ? -1 : x > y ? 1 : 0;
    return c * sign || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  });
}

const tally = () => ({ count: 0, size: 0, duration: 0 });
const add = (sum, r) => {
  sum.count++;
  sum.size += r.size;
  sum.duration += r.duration;
};

export function summarize(rows) {
  const s = {
    total: rows.length,
    needs: { ...tally(), byReason: { container: tally(), audio: tally(), video: tally() } },
    done: { ...tally(), transcodeSize: 0 },
    ok: tally(),
    unknown: tally(),
  };
  for (const r of rows) {
    const status = statusOf(r);
    if (status === "needs") {
      add(s.needs, r);
      add(s.needs.byReason[r.category], r);
    } else if (status === "done") {
      add(s.done, r);
      s.done.transcodeSize += r.transcode?.size ?? 0;
    } else add(status === "ok" ? s.ok : s.unknown, r);
  }
  return s;
}

/** Video codecs and containers among the rows, most common first. */
export function facets(rows) {
  const count = (pick) => {
    const m = new Map();
    for (const r of rows) {
      const k = pick(r);
      if (k) m.set(k, (m.get(k) ?? 0) + 1);
    }
    return [...m].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  };
  return { codecs: count((r) => r.vcodec), containers: count((r) => r.container) };
}

/** Transcodes that no scene of the library points to (stash's "cleanup generated" removes those too). */
export function orphans(files, rows) {
  const known = new Set(rows.map((r) => r.hash?.toLowerCase()).filter(Boolean));
  return files.filter((f) => !known.has(f.hash.toLowerCase()));
}

// ---------- What a run will take ----------
export const MODES = ["remux", "audio", "encode"];

export const MODE_LABEL = { remux: "Remux", audio: "Audio", encode: "Re-encode" };

/** What the backend will do with a scene's file under these options (without its pixel format, which only ffprobe knows). */
export function planMode(
  row,
  o,
  /** keyframes further apart than a seek can bear: the backend re-encodes instead of copying */
  farKeyframes = false,
) {
  const shorter = row.width && row.height ? Math.min(row.width, row.height) : 0;
  const scale = o.maxHeight > 0 && shorter > o.maxHeight;
  const videoCopy = (row.vcodec === "h264" || (o.keepHevc && row.vcodec === "hevc")) && !scale && !o.forceVideo && !farKeyframes;
  if (!videoCopy) return "encode";
  return !row.acodec || row.acodec === "aac" || row.acodec === "mp3" ? "remux" : "audio";
}

/** Media seconds per second of work, per mode, when nothing better is known. */
export function defaultSpeeds(cpus) {
  return { remux: 80, audio: 30, encode: cpus >= 8 ? 5 : cpus >= 4 ? 3 : 1.5 };
}

/** Speeds seen in earlier batches (backend `modeStats`), falling back per mode. */
export function learnSpeeds(batches, fallback) {
  const speeds = { ...fallback };
  const learned = [];
  for (const mode of MODES) {
    let media = 0;
    let wall = 0;
    for (const b of batches) {
      const s = b.modeStats?.[mode];
      if (s) {
        media += s.media;
        wall += s.wall;
      }
    }
    if (media > 30 && wall > 2) {
      speeds[mode] = media / wall;
      learned.push(mode);
    }
  }
  return { speeds, learned };
}

/** x264 at CRF 23 needs about this many bits per second at a given height. */
const BITRATE = [
  [240, 0.4e6],
  [360, 0.8e6],
  [480, 1.3e6],
  [720, 2.5e6],
  [1080, 4.5e6],
  [1440, 8e6],
  [2160, 14e6],
];

export function encodedBitrate(height, crf) {
  const h = height || 720;
  let base = BITRATE[BITRATE.length - 1][1];
  for (let i = 0; i < BITRATE.length; i++) {
    if (h <= BITRATE[i][0]) {
      const [h1, b1] = BITRATE[i];
      const [h0, b0] = BITRATE[i - 1] ?? [0, 0];
      base = b0 + ((b1 - b0) * (h - h0)) / (h1 - h0);
      break;
    }
  }
  return base * Math.pow(2, (23 - crf) / 6) + 128e3;
}

export function estimate(rows, o, speeds, farKeyframes = false) {
  const e = {
    count: rows.length,
    byMode: { remux: { count: 0, media: 0, size: 0 }, audio: { count: 0, media: 0, size: 0 }, encode: { count: 0, media: 0, size: 0 } },
    sourceBytes: 0,
    mediaSeconds: 0,
    seconds: 0,
    outBytes: 0,
  };
  for (const r of rows) {
    const mode = planMode(r, o, farKeyframes);
    const m = e.byMode[mode];
    m.count++;
    m.media += r.duration;
    m.size += r.size;
    e.sourceBytes += r.size;
    e.mediaSeconds += r.duration;
    if (mode === "encode") {
      const height = o.maxHeight && r.height > o.maxHeight ? o.maxHeight : r.height;
      e.outBytes += (r.duration * encodedBitrate(height, o.crf)) / 8;
    } else e.outBytes += r.size;
  }
  for (const mode of MODES) e.seconds += e.byMode[mode].media / Math.max(0.1, speeds[mode]);
  return e;
}

// ---------- Runs ----------
export const NEEDED_TASK = "Transcode scenes that need it";

export const isLive = (b) => b.state === "running" || b.state === "queued";

/** The batch to show first: the one running, else a queued one, else the newest. */
export function pickBatch(batches, selected) {
  const chosen = selected ? batches.find((b) => b.id === selected) : undefined;
  return chosen ?? batches.find((b) => b.state === "running") ?? batches.find((b) => b.state === "queued") ?? batches[0] ?? null;
}

/** Seconds left, from the work done so far in the time spent working (null before there is a rate). */
export function eta(b) {
  if (b.state !== "running" || !b.mediaDone || b.activeSeconds < 3) return null;
  return Math.max(0, (b.mediaTotal - b.mediaDone) * (b.activeSeconds / b.mediaDone));
}

/** Seconds left for a running file. */
export function itemEta(it) {
  if (it.state !== "running" || it.speed <= 0 || !it.duration) return null;
  return (it.duration * (1 - it.progress)) / it.speed;
}

/** Fraction of the batch's media done. */
export const batchProgress = (b) => (b.mediaTotal ? Math.min(1, b.mediaDone / b.mediaTotal) : b.state === "done" ? 1 : 0);

export const jobDescription = (batchId, count) => `[transcode ${batchId}] Transcode ${count} scene${count === 1 ? "" : "s"}`;

/** The stash job that runs a batch (one started from the page carries its id in the description). */
export function findJob(queue, b) {
  const active = queue.filter((j) => j.status !== "FINISHED" && j.status !== "CANCELLED" && j.status !== "FAILED");
  return (
    active.find((j) => b.jobId && j.id === b.jobId) ??
    active.find((j) => j.description.includes(`[transcode ${b.id}]`)) ??
    (b.id.startsWith("needed-") ? active.find((j) => j.description.includes(NEEDED_TASK)) : undefined) ??
    null
  );
}

export function outcome(b) {
  const c = b.counts;
  const parts = [t("{n} transcoded", { n: c.done })];
  if (c.failed) parts.push(t("{n} failed", { n: c.failed }));
  if (c.skipped) parts.push(t("{n} skipped", { n: c.skipped }));
  if (c.queued + c.running) parts.push(t("{n} left", { n: c.queued + c.running }));
  return parts.join(", ");
}

export const stateLabel = (b) =>
  b.state === "running" ? (b.paused ? t("Paused") : t("Running")) : b.state === "queued" ? t("Waiting") : b.state === "done" ? t("Finished") : b.state === "stopped" ? t("Stopped") : t("Failed");

/** Wall time of a finished batch, seconds. */
export const batchDuration = (b) => (b.startedAt && b.finishedAt ? b.finishedAt - b.startedAt : null);

export const newBatchId = () => `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;

// ---------- Remembered on this device ----------
const pref = (name, fallback) => store.get("tc" + name, fallback);
export const loadFilter = () => ({ ...DEFAULT_FILTER, ...pref("Filter", {}) });
export const saveFilter = (f) => store.set("tcFilter", { ...f, q: "" });

/** The last choices, over the backend's defaults (a choice the machine can't do any more is dropped). HEVC is kept when the device plays it. */
export function loadOptions(defaults, encoders, hevcOk) {
  const o = { ...defaults, ...pref("Options", {}), keepHevc: hevcOk };
  if (!encoders.includes(o.encoder)) o.encoder = defaults.encoder;
  return o;
}
export const saveOptions = (o) => store.set("tcOptions", o);

function canPlayHevc() {
  return document.createElement("video").canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"') !== "";
}
/** Does this device play HEVC? The switch on the page, else what the browser says. */
export const deviceHevcOk = () => pref("Hevc", null) ?? canPlayHevc();
export const saveHevc = (v) => store.set("tcHevc", v);

// ---------- Backend ----------
export const backend = {
  info: () => runBackend({ mode: "tc_info" }),
  transcodes: () => runBackend({ mode: "tc_transcodes" }),
  remove: (hashes, more = {}) => runBackend({ mode: "tc_delete", hashes, ...more }), // more: { orphans, partials }
  status: () => runBackend({ mode: "tc_status" }),
  sceneStatus: (sceneIds) => runBackend({ mode: "tc_scene_status", sceneIds }),
  seekCheck: (sceneId) => runBackend({ mode: "tc_seek", sceneId }),
  items: (batchId) => runBackend({ mode: "tc_items", batchId }), // {} = that run is gone
  control: (batchId, action, sceneIds = []) => runBackend({ mode: "tc_control", batchId, action, sceneIds }),
};

/** Queues one Stash job for the scenes; returns its id. */
export async function startBatch(batchId, sceneIds, options) {
  const d = await gql(`mutation($d: String, $a: Map) { runPluginTask(plugin_id: "stashui", description: $d, args_map: $a) }`, {
    d: jobDescription(batchId, sceneIds.length),
    a: { mode: "tc_run", batchId, sceneIds, options },
  });
  pokeJobs();
  // so the Activity tab shows the run while it waits for other jobs
  await runBackend({ mode: "tc_mark_queued", batchId, jobId: d.runPluginTask, sceneIds, options }).catch(() => {});
  return d.runPluginTask;
}

export const jobs = {
  queue: async () => (await gql(`query { jobQueue { id status description progress } }`)).jobQueue || [],
  stop: (id) => gql(`mutation($id: ID!) { stopJob(job_id: $id) }`, { id }),
};

// Once per page: it tests the encoders on the computer Stash runs on (kept there for an hour)
let infoOnce = null;
export function loadInfo(retry = false) {
  if (!infoOnce || retry) {
    infoOnce = backend.info();
    infoOnce.catch(() => (infoOnce = null));
  }
  return infoOnce;
}

const PAGE = 500;

/** Every scene with the file facts the page needs, 500 at a time. */
export async function loadLibrary(onProgress) {
  const scenes = [];
  for (let page = 1; ; page++) {
    const data = await gql(
      `query($page: Int!, $per: Int!) {
        findScenes(filter: {page: $page, per_page: $per, sort: "path"}) {
          count
          scenes {
            id title studio { name }
            files { path format video_codec audio_codec width height duration size fingerprints { type value } }
          }
        }
      }`,
      { page, per: PAGE },
    );
    scenes.push(...data.findScenes.scenes);
    onProgress(scenes.length, data.findScenes.count);
    if (!data.findScenes.scenes.length || scenes.length >= data.findScenes.count) return scenes;
  }
}

// ---------- One scene, followed while a run works on it ----------
/** The scene is in a batch that hasn't finished with it. */
export const isBusy = (st) =>
  !!st && (!!st.live || st.record?.state === "queued" || st.record?.state === "running" || !!st.partial?.active);

/** The batch the scene is in now, if any. */
export const busyBatchId = (st) => (isBusy(st) ? (st.live?.batchId ?? st.record?.batchId ?? null) : null);

export function followScene(sceneId, onChange) {
  let status = null;
  let namingAlgorithm = "OSHASH";
  let job = null;
  let loading = true;
  let error = null;
  let disposed = false;
  let timer = null;
  let inFlight = false;

  const state = () => ({ status, namingAlgorithm, job, loading, error });
  const changed = () => !disposed && onChange(state());

  const stop = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };

  async function poll() {
    if (disposed || inFlight) return;
    inFlight = true;
    try {
      const res = await backend.sceneStatus([sceneId]);
      if (disposed) return;
      namingAlgorithm = res.namingAlgorithm || namingAlgorithm;
      status = res.scenes[sceneId] ?? { scene: null, hash: null, transcode: null, partial: null, record: null, live: null };
      error = null;
      const batchId = busyBatchId(status);
      if (batchId) {
        const queue = await jobs.queue().catch(() => []);
        const found = findJob(queue, { id: batchId, jobId: job?.id ?? null });
        job = found ?? (job && queue.some((j) => j.id === job.id) ? job : null);
      } else job = null;
    } catch (e) {
      error = e.message;
    }
    loading = false;
    inFlight = false;
    changed();
    stop();
    if (!disposed && isBusy(status)) timer = setTimeout(poll, 2000);
  }

  void poll();

  return {
    state,
    track(batchId, jobId) {
      job = { id: jobId, status: "READY", description: `[transcode ${batchId}]`, progress: null };
      const base = status ?? { scene: null, hash: null, partial: null, transcode: null, record: null, live: null };
      status = {
        ...base,
        live: null,
        record: {
          sceneId, batchId, batchState: "queued", batchTotal: 1, title: "", path: "", hash: base.hash, size: 0, duration: 0, state: "queued",
          mode: null, progress: 0, speed: 0, fps: 0, outSize: null, startedAt: null, finishedAt: null, error: null, note: null,
        },
      };
      changed();
      stop();
      timer = setTimeout(poll, 500);
    },
    refresh() {
      stop();
      void poll();
    },
    dispose() {
      disposed = true;
      stop();
    },
  };
}
