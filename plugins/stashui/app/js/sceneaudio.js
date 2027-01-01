// The sound of a scene: gain, loudness normalization, delay and channels are saved per scene (backend: sceneaudio.py) and
// sound the same on every device; boost, equalizer, balance and compressor belong to this device (kept in the browser).
// All of it happens in the browser, in a Web Audio chain behind the player's <video> – no file is changed.
// The panel is views/audiopanel.js.

import { store } from "./ui.js";
import { t } from "./i18n.js";
import { runBackend } from "./interactive.js";

// ---------- Settings: ranges, presets, dB maths ----------
export const GAIN_RANGE = [-24, 24];
export const BOOST_RANGE = [0, 12];
export const DELAY_RANGE = [0, 1000];
export const EQ_RANGE = [-12, 12];

/** Centre frequencies of the equalizer, Hz. The first is a low shelf, the last a high shelf. */
export const EQ_BANDS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];

export const EQ_PRESETS = [
  { id: "flat", label: "Flat", bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { id: "bass", label: "Bass boost", bands: [6, 5, 4, 2, 0, 0, 0, 0, 0, 0] },
  { id: "bassCut", label: "Less bass", bands: [-8, -6, -4, -2, 0, 0, 0, 0, 0, 0] },
  { id: "treble", label: "Treble boost", bands: [0, 0, 0, 0, 0, 1, 2, 4, 5, 6] },
  { id: "voice", label: "Voices", bands: [-4, -3, -1, 1, 3, 4, 4, 3, 0, -2] },
  { id: "loudness", label: "Loudness (quiet listening)", bands: [5, 4, 2, 0, -1, -1, 0, 2, 4, 5] },
  { id: "small", label: "Small speakers", bands: [-10, -6, -2, 2, 3, 2, 1, 1, 0, 0] },
  { id: "warm", label: "Warm", bands: [2, 3, 2, 1, 0, -1, -2, -3, -3, -4] },
];

export const PROFILES = [
  { id: "voiceBoost", label: "Voice boost", hint: "lifts the speech range a little and evens out loud and quiet lines",
    boost: 3, eq: [-4, -3, -2, 0, 2, 4, 5, 4, 1, -1], compressor: "light" },
  { id: "dialogue", label: "Clear dialogue", hint: "for films and shows with quiet speech under loud effects and music",
    boost: 3, eq: [-6, -5, -3, 0, 2, 4, 6, 5, 2, 0], compressor: "medium" },
  { id: "muteMusic", label: "Voice focus (less music)", hint: "cuts the bass and treble where music lives and lifts the speech range. Music that sits in the voice range stays",
    boost: 4, eq: [-12, -12, -10, -7, -2, 3, 5, 3, -5, -10], compressor: "medium" },
  { id: "muteVoice", label: "Music focus (less voice)", hint: "dips the speech range so the music and bass stand out; voices don't vanish",
    boost: 0, eq: [2, 2, 1, 0, -3, -5, -5, -3, 0, 1], compressor: "off" },
  { id: "night", label: "Night mode", hint: "everything about as loud, less bass; for quiet listening",
    boost: 0, eq: [-6, -4, -2, 0, 0, 0, 1, 1, 0, -1], compressor: "strong" },
  { id: "soft", label: "Softer highs", hint: "takes the edge off harsh or hissy recordings",
    boost: 0, eq: [0, 0, 0, 0, 0, 0, -2, -4, -5, -4], compressor: "off" },
  { id: "laptop", label: "Laptop speakers", hint: "no bass the speakers can't play, more body in the middle, light compression",
    boost: 2, eq: [-10, -6, -2, 2, 3, 2, 1, 1, 0, 0], compressor: "light" },
];

export const COMPRESSOR_LEVELS = [
  { id: "off", label: "Off", hint: "the sound as it is" },
  { id: "light", label: "Light", hint: "tames the loudest moments" },
  { id: "medium", label: "Medium", hint: "evens out loud and quiet parts" },
  { id: "strong", label: "Strong (night mode)", hint: "everything about as loud; for quiet listening" },
];

/** DynamicsCompressorNode settings per level; makeup gain brings the squashed sound back up. */
export const COMPRESSOR = {
  light: { threshold: -18, ratio: 2.5, knee: 10, attack: 0.01, release: 0.25, makeup: 3 },
  medium: { threshold: -28, ratio: 5, knee: 12, attack: 0.005, release: 0.3, makeup: 7 },
  strong: { threshold: -40, ratio: 12, knee: 15, attack: 0.003, release: 0.4, makeup: 12 },
};

/** Loudness targets for the one-click normalisation. */
export const TARGETS = [
  { lufs: -14, label: "−14 LUFS (streaming services)" },
  { lufs: -16, label: "−16 LUFS (podcasts, Apple)" },
  { lufs: -18, label: "−18 LUFS (quieter)" },
  { lufs: -23, label: "−23 LUFS (broadcast, EBU R128)" },
];

export const DEFAULT_SCENE = { gain: 0, delay: 0, mono: false, swap: false, side: "both", track: null };

export const CHANNEL_MODES = [
  { id: "stereo", label: "As recorded", hint: "" },
  { id: "mono", label: "Mono (both sides mixed)", hint: "for a file with sound on one side only" },
  { id: "left", label: "Left side only, on both speakers", hint: "the right side is dropped" },
  { id: "right", label: "Right side only, on both speakers", hint: "the left side is dropped" },
  { id: "swap", label: "Swapped left and right", hint: "" },
];

export function channelMode(s) {
  if (s.side === "left" || s.side === "right") return s.side;
  if (s.mono) return "mono";
  if (s.swap) return "swap";
  return "stereo";
}

/** The scene fields a channel mode stands for. */
export function channelFields(mode) {
  return { mono: mode === "mono", swap: mode === "swap", side: mode === "left" || mode === "right" ? mode : "both" };
}

export const DEFAULT_DEVICE = { bypass: false, boost: 0, balance: 0, eq: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], compressor: "off", preservesPitch: true };

const num = (v, fallback) => (typeof v === "number" && isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && isFinite(Number(v)) ? Number(v) : fallback);
const clamp = (v, [lo, hi]) => Math.max(lo, Math.min(hi, v));
/** to the nearest step */
const snap = (v, step) => Math.round(v / step) * step;

export function clampScene(raw) {
  const r = raw ?? {};
  const track = r.track == null ? null : Math.floor(num(r.track, -1));
  return {
    gain: clamp(snap(num(r.gain, 0), 0.5), GAIN_RANGE),
    delay: clamp(Math.round(num(r.delay, 0)), DELAY_RANGE),
    mono: r.mono === true,
    swap: r.swap === true,
    side: r.side === "left" || r.side === "right" ? (r.side) : "both",
    track: track != null && track >= 0 ? track : null,
  };
}

export function clampDevice(raw) {
  const r = raw ?? {};
  const eq = EQ_BANDS.map((_, i) => clamp(snap(num(Array.isArray(r.eq) ? r.eq[i] : 0, 0), 0.5), EQ_RANGE));
  const compressor = COMPRESSOR_LEVELS.some((c) => c.id === r.compressor) ? (r.compressor) : "off";
  return {
    bypass: r.bypass === true,
    boost: clamp(snap(num(r.boost, 0), 0.5), BOOST_RANGE),
    balance: clamp(snap(num(r.balance, 0), 0.05), [-1, 1]),
    eq,
    compressor,
    preservesPitch: r.preservesPitch !== false,
  };
}

export const isNeutralScene = (s) => s.gain === 0 && s.delay === 0 && !s.mono && !s.swap && s.side === "both" && s.track == null;

/** Nothing in these would change the sound (bypass aside: a bypassed device is neutral too). */
export const isNeutralDevice = (d) =>
  d.bypass || (d.boost === 0 && d.balance === 0 && d.eq.every((b) => b === 0) && d.compressor === "off");

export const sameScene = (a, b) =>
  a.gain === b.gain && a.delay === b.delay && a.mono === b.mono && a.swap === b.swap && a.side === b.side && a.track === b.track;

/** The profile these device settings are exactly, if any. */
export const profileOf = (d) =>
  PROFILES.find((p) => p.boost === d.boost && p.compressor === d.compressor && p.eq.every((b, i) => b === d.eq[i]));

/** The device settings a profile sets (the rest of the device is kept). */
export const profileFields = (p) => ({ boost: p.boost, eq: [...p.eq], compressor: p.compressor });

/** The preset whose bands these are, or "custom". */
export function presetOf(eq) {
  return EQ_PRESETS.find((p) => p.bands.every((b, i) => b === eq[i]))?.id ?? "custom";
}

export const dbToGain = (db) => Math.pow(10, db / 20);
export const gainToDb = (gain) => (gain > 0 ? 20 * Math.log10(gain) : -Infinity);

/** "+6 dB", "−3.5 dB", "0 dB" */
export function db(value, digits = 1) {
  const v = Math.round(value * 10 ** digits) / 10 ** digits;
  const text = Number.isInteger(v) ? String(Math.abs(v)) : Math.abs(v).toFixed(digits).replace(/\.?0+$/, "");
  return `${v > 0 ? "+" : v < 0 ? "−" : ""}${text} dB`;
}

/** The gain that brings a measured loudness to the target, within what the slider allows. */
export function normalizeGain(integrated, targetLufs) {
  return clamp(snap(targetLufs - integrated, 0.5), GAIN_RANGE);
}

/** Playing this gain would push the true peak above −1 dBTP: expect clipping without a compressor. */
export const clipRisk = (loudness, gainDb) =>
  loudness?.truePeak != null && loudness.truePeak + gainDb > -1;

/** What the scene would sound like after normalising: the measured loudness plus the gain. */
export const playedLoudness = (loudness, gainDb) =>
  loudness?.integrated == null ? null : loudness.integrated + gainDb;

/** One line saying what is applied: "+6 dB · mono · 120 ms later · Bass boost · night mode" (empty when nothing is). */
export function summary(scene, device) {
  const bits = [];
  const total = scene.gain + (device.bypass ? 0 : device.boost);
  if (total !== 0) bits.push(db(total));
  if (scene.side !== "both") bits.push(t(scene.side === "left" ? "left side only" : "right side only"));
  else if (scene.mono) bits.push(t("mono"));
  else if (scene.swap) bits.push(t("L/R swapped"));
  if (scene.delay) bits.push(t("{n} ms later", { n: scene.delay }));
  if (scene.track != null) bits.push(t("track {n}", { n: scene.track + 1 }));
  if (!device.bypass) {
    if (device.balance !== 0) bits.push(t(device.balance < 0 ? "balance left {n}%" : "balance right {n}%", { n: Math.round(Math.abs(device.balance) * 100) }));
    const profile = profileOf(device);
    const preset = presetOf(device.eq);
    if (profile) bits.push(t(profile.label));
    else {
      if (preset !== "flat") bits.push(preset === "custom" ? t("custom EQ") : t(EQ_PRESETS.find((p) => p.id === preset).label));
      if (device.compressor !== "off") bits.push(device.compressor === "strong" ? t("night mode") : device.compressor === "medium" ? t("medium compression") : t("light compression"));
    }
  }
  return bits.join(" · ");
}

/** "stereo", "5.1", "mono", "7.1" from a channel count and ffprobe's layout */
export function channelsLabel(channels, layout) {
  if (layout) {
    const known = { mono: "mono", stereo: "stereo", "5.1": "5.1", "5.1(side)": "5.1", "7.1": "7.1", quad: "quad", "2.1": "2.1" };
    if (known[layout]) return known[layout];
    return layout;
  }
  if (channels === 1) return "mono";
  if (channels === 2) return "stereo";
  if (channels === 6) return "5.1";
  if (channels === 8) return "7.1";
  return channels ? `${channels} ch` : "?";
}

/** "AAC LC · stereo · 48 kHz · 192 kb/s · English" */
export function streamLabel(s) {
  const codec = s.codec.toUpperCase() + (s.profile && !/^(unknown|main)$/i.test(s.profile) ? ` ${s.profile}` : "");
  const bits = [codec, channelsLabel(s.channels, s.layout)];
  if (s.sampleRate) bits.push(`${(s.sampleRate / 1000).toFixed(s.sampleRate % 1000 ? 1 : 0)} kHz`);
  if (s.bitrate) bits.push(`${Math.round(s.bitrate / 1000)} kb/s`);
  if (s.language) bits.push(languageName(s.language));
  if (s.title) bits.push(s.title);
  return bits.join(" · ");
}

const LANGUAGES = {
  eng: "English", jpn: "Japanese", ger: "German", deu: "German", fre: "French", fra: "French", spa: "Spanish", ita: "Italian", por: "Portuguese", rus: "Russian",
  kor: "Korean", chi: "Chinese", zho: "Chinese", dut: "Dutch", nld: "Dutch", swe: "Swedish", nor: "Norwegian", dan: "Danish", fin: "Finnish", pol: "Polish",
  cze: "Czech", ces: "Czech", hun: "Hungarian", tha: "Thai", vie: "Vietnamese", ara: "Arabic", heb: "Hebrew", tur: "Turkish", ind: "Indonesian", hin: "Hindi",
};

export const languageName = (code) => LANGUAGES[code.toLowerCase()] ?? code;

// ---------- The chain ----------
// The Web Audio chain over the player's <video>: gain → equalizer → compressor →
// balance → channel stage (swap, mono) → delay → output, with a level meter on
// the output. createMediaElementSource() can only be called once per element,
// so a graph stays with its element (WeakMap) and settings are re-applied to it.
//
//   source → input gain → eq[0..9] → (compressor·wet | dry) → panner
//          → splitter → merger (swap, or one side on both) → mono stage → delay → out → destination
//                                                               └→ analysers L/R

const attached = new WeakMap();

// One context for every video: the player makes a new <video> per scene (and keeps the neighbours ready), and
// browsers only allow a handful of contexts
let shared = null;
function audioContext() {
  const Ctor = window.AudioContext || window.webkitAudioContext;
  if (!shared && Ctor) shared = new Ctor();
  return shared;
}

// Without a click or key on the page yet, resume() doesn't fail in Chrome: it waits, possibly for good
async function started(ctx) {
  if (ctx.state !== "running") await Promise.race([ctx.resume().catch(() => {}), new Promise((r) => setTimeout(r, 250))]);
  return ctx.state === "running";
}

// A video from another address (Stash behind an external host name) would go silent in Web Audio, for good
const sameOrigin = (video) => {
  const src = video.currentSrc || video.src;
  return !src || src.startsWith("blob:") || new URL(src, location.href).origin === location.origin;
};

/** The graph already made for this element, if any. */
const graphOf = (video) => attached.get(video);

function set(ctx, param, value, smooth = 0.02) {
  if (typeof param.setTargetAtTime === "function") param.setTargetAtTime(value, ctx.currentTime, smooth);
  else param.value = value;
}

const SILENCE = -Infinity;

function peakDb(analyser, buffer) {
  if (typeof analyser.getFloatTimeDomainData !== "function") return SILENCE;
  analyser.getFloatTimeDomainData(buffer);
  let peak = 0;
  for (let i = 0; i < buffer.length; i++) {
    const v = Math.abs(buffer[i]);
    if (v > peak) peak = v;
  }
  return peak > 0 ? 20 * Math.log10(peak) : SILENCE;
}

/** Hooks the element to the context (once) and returns the graph. */
function createGraph(video, ctx) {
  const existing = attached.get(video);
  if (existing) return existing;

  const source = ctx.createMediaElementSource(video);
  const input = ctx.createGain();
  const eq = EQ_BANDS.map((hz, i) => {
    const f = ctx.createBiquadFilter();
    f.type = i === 0 ? "lowshelf" : i === EQ_BANDS.length - 1 ? "highshelf" : "peaking";
    f.frequency.value = hz;
    if (f.type === "peaking") f.Q.value = 1.1;
    f.gain.value = 0;
    return f;
  });
  const junction = ctx.createGain();
  junction.channelCountMode = "explicit"; // (a mono file on both sides at full level)
  junction.channelCount = 2;
  const compressor = ctx.createDynamicsCompressor();
  const wet = ctx.createGain();
  const dry = ctx.createGain();
  wet.gain.value = 0;
  // StereoPannerNode is missing from very old WebKit builds: balance then does nothing.
  const panner = typeof ctx.createStereoPanner === "function" ? ctx.createStereoPanner() : null;
  const splitter = ctx.createChannelSplitter(2);
  const merger = ctx.createChannelMerger(2);
  const monoStage = ctx.createGain();
  monoStage.channelCountMode = "explicit";
  monoStage.channelInterpretation = "speakers";
  monoStage.channelCount = 2;
  const delay = ctx.createDelay(2);
  const out = ctx.createGain();
  out.channelCountMode = "explicit"; // (the meter shows both sides, in mono too)
  out.channelCount = 2;
  const meterSplit = ctx.createChannelSplitter(2);
  const analysers = [ctx.createAnalyser(), ctx.createAnalyser()];
  for (const a of analysers) a.fftSize = 1024;
  const buffer = new Float32Array(1024);

  source.connect(input);
  let last = input;
  for (const f of eq) {
    last.connect(f);
    last = f;
  }
  last.connect(junction);
  junction.connect(compressor);
  compressor.connect(wet);
  junction.connect(dry);
  const afterComp = panner ?? splitter;
  wet.connect(afterComp);
  dry.connect(afterComp);
  if (panner) panner.connect(splitter);
  let wiring = "";
  /** one side on both outputs, or the two sides straight or swapped */
  const wire = (swap, side) => {
    const key = side === "both" ? (swap ? "swap" : "straight") : side;
    if (key === wiring) return;
    splitter.disconnect();
    if (side === "both") {
      splitter.connect(merger, 0, swap ? 1 : 0);
      splitter.connect(merger, 1, swap ? 0 : 1);
    } else {
      const from = side === "left" ? 0 : 1;
      splitter.connect(merger, from, 0);
      splitter.connect(merger, from, 1);
    }
    wiring = key;
  };
  wire(false, "both");
  merger.connect(monoStage);
  monoStage.connect(delay);
  delay.connect(out);
  out.connect(ctx.destination);
  out.connect(meterSplit);
  meterSplit.connect(analysers[0], 0);
  meterSplit.connect(analysers[1], 1);

  const graph = {
    context: ctx,
    apply(scene, device) {
      const on = !device.bypass;
      set(ctx, input.gain, dbToGain(scene.gain + (on ? device.boost : 0)));
      eq.forEach((f, i) => set(ctx, f.gain, on ? device.eq[i] : 0));
      const level = on && device.compressor !== "off" ? COMPRESSOR[device.compressor] : null;
      if (level) {
        set(ctx, compressor.threshold, level.threshold);
        set(ctx, compressor.ratio, level.ratio);
        set(ctx, compressor.knee, level.knee);
        set(ctx, compressor.attack, level.attack);
        set(ctx, compressor.release, level.release);
        set(ctx, wet.gain, dbToGain(level.makeup));
        set(ctx, dry.gain, 0);
      } else {
        set(ctx, wet.gain, 0);
        set(ctx, dry.gain, 1);
      }
      if (panner) set(ctx, panner.pan, on ? device.balance : 0);
      wire(scene.swap, scene.side);
      const channels = scene.mono ? 1 : 2;
      if (monoStage.channelCount !== channels) monoStage.channelCount = channels;
      set(ctx, delay.delayTime, scene.delay / 1000, 0.05);
    },
    levels: () => ({ left: peakDb(analysers[0], buffer), right: peakDb(analysers[1], buffer) }),
    state: () => ctx.state,
    resume: () => started(ctx),
  };
  // The video is given back: nothing of its chain may stay connected to the shared context
  graph.close = () => {
    for (const n of [source, input, ...eq, junction, compressor, wet, dry, panner, splitter, merger, monoStage, delay, out, meterSplit]) n && n.disconnect();
  };
  attached.set(video, graph);
  return graph;
}

// ---------- Saved per scene ----------
let all = null; // { sceneId: settings } – every scene with settings of its own
const savedScenes = () => (all ||= runBackend({ mode: "audio_settings" }).catch((e) => {
  all = null;
  throw e;
}));
// One save after the other per scene; who opens the scene again waits for the last one
const saves = new Map();
const allSaved = (sceneId) => (saves.get(sceneId) || Promise.resolve()).catch(() => {});
function saveScene(sceneId, scene) {
  const job = allSaved(sceneId).then(async () => {
    const { settings } = await runBackend({ mode: "audio_save", scene_id: sceneId, settings: isNeutralScene(scene) ? null : scene });
    const known = await savedScenes().catch(() => ({}));
    if (settings) known[sceneId] = settings;
    else delete known[sceneId];
    return settings;
  });
  saves.set(sceneId, job);
  return job;
}

// ---------- One scene in the player ----------
const SAVE_DELAY = 700;

// The sound of one scene on one <video>. The player opens it with its own element, so the saved settings also
// apply while the panel is folded; dispose() when the video is given back.
// deps: { onPitch() } – "keep the pitch" was switched (the player has the last word on it, see "Sound in slow motion")
export function openAudio(sceneId, video, deps = {}) {
  const subscribers = new Set();
  let scene = { ...DEFAULT_SCENE };
  let saved = { ...DEFAULT_SCENE };
  let device = clampDevice(store.get("audioDevice", null));
  let info = null;
  let loading = true;
  let error = null;
  let graph = graphOf(video) || null;
  let processing = "none";
  let touched = false;
  let sceneTouched = false;
  let saving = "idle";
  let saveError = null;
  let probing = false;
  let measuring = null;
  let actionError = null;
  let original = false;
  let disposed = false;
  let creating = false;
  let saveTimer = null;
  let gestureCleanup = null;

  const state = () => ({
    sceneId, scene, device, saved, info, loading, error, processing,
    tracks: video.audioTracks ? video.audioTracks.length : null, saving, saveError, probing, measuring, actionError, original,
  });
  const notify = () => {
    if (disposed) return;
    const s = state();
    for (const fn of subscribers) fn(s);
  };

  /** The audio track lives on the element itself, no graph needed (Safari only). */
  function applyElement() {
    const tracks = video.audioTracks;
    if (tracks && tracks.length > 1) {
      const want = scene.track != null && scene.track < tracks.length ? scene.track : null;
      if (want != null) for (let i = 0; i < tracks.length; i++) tracks[i].enabled = i === want;
    }
  }

  const needsGraph = () => touched || !isNeutralScene(scene) || !isNeutralDevice(device);

  async function applyAll() {
    if (!graph && needsGraph()) await ensureGraph();
    if (graph) graph.apply(original ? DEFAULT_SCENE : scene, original ? { ...DEFAULT_DEVICE, bypass: true } : device);
  }

  async function ensureGraph() {
    if (graph || creating || disposed) return;
    const ctx = sameOrigin(video) ? audioContext() : null;
    if (!ctx) {
      processing = "unavailable";
      return notify();
    }
    creating = true;
    if (!(await started(ctx)) || disposed) {
      // Hooking the element to a suspended context would mute it: wait for a click instead.
      creating = false;
      if (!disposed) {
        processing = "waiting";
        armGesture();
        notify();
      }
      return;
    }
    try {
      graph = createGraph(video, ctx);
    } catch (e) {
      console.warn("[Stash UI] sound", e);
      creating = false;
      processing = "unavailable";
      return notify();
    }
    processing = "running";
    ctx.addEventListener("statechange", onState);
    creating = false;
    notify();
  }

  function onState() {
    if (!graph || disposed) return;
    processing = graph.state();
    if (processing === "suspended") armGesture();
    notify();
  }

  /** On the next click, key or play, try the processing chain again. */
  function armGesture() {
    gestureCleanup?.();
    const retry = () => {
      gestureCleanup?.();
      gestureCleanup = null;
      if (disposed) return;
      if (graph) void graph.resume().then((ok) => {
        processing = ok ? "running" : graph.state();
        if (!ok) armGesture();
        notify();
      });
      else void applyAll();
    };
    const opts = { once: true, capture: true };
    document.addEventListener("pointerup", retry, opts);
    document.addEventListener("keydown", retry, opts);
    video.addEventListener("play", retry, opts);
    gestureCleanup = () => {
      document.removeEventListener("pointerup", retry, opts);
      document.removeEventListener("keydown", retry, opts);
      video.removeEventListener("play", retry, opts);
    };
  }

  function scheduleSave() {
    if (saveTimer) clearTimeout(saveTimer);
    saving = "saving";
    saveError = null;
    saveTimer = setTimeout(() => void save(), SAVE_DELAY);
  }

  async function save() {
    saveTimer = null;
    const want = { ...scene };
    try {
      const res = await saveScene(sceneId, want);
      if (disposed) return;
      saved = clampScene(res);
      // the user went on changing: another save is already scheduled
      saving = saveTimer ? "saving" : sameScene(saved, scene) ? "saved" : "error";
      if (saving === "error") saveError = t("the backend saved something else");
    } catch (e) {
      if (disposed) return;
      saving = "error";
      saveError = e.message;
    }
    notify();
  }

  // The settings alone (all scenes at once, asked for once per page): enough to play the scene the way it should sound
  async function loadSettings() {
    await allSaved(sceneId);
    const known = await savedScenes().catch(() => ({})); // (no backend: the scene plays as recorded; the panel says why)
    if (disposed || sceneTouched) return;
    saved = clampScene(known[sceneId]);
    scene = { ...saved };
    applyElement();
    await applyAll();
    notify();
  }

  // What the panel shows of the file – only asked for when it is open
  async function load() {
    loading = true;
    error = null;
    notify();
    try {
      await allSaved(sceneId);
      const res = await runBackend({ mode: "audio_scene", scene_id: sceneId });
      if (disposed) return;
      info = res;
      if (!sceneTouched) {
        saved = clampScene(res.settings);
        scene = { ...saved };
      }
    } catch (e) {
      if (disposed) return;
      error = e.message;
    }
    loading = false;
    applyElement();
    await applyAll();
    notify();
  }

  const activeStream = () => {
    if (scene.track != null) return scene.track;
    const streams = info?.probe?.streams ?? [];
    return streams.find((s) => s.default)?.index ?? streams[0]?.index ?? 0;
  };

  const session = {
    state,
    subscribe(fn) {
      subscribers.add(fn);
      return () => void subscribers.delete(fn);
    },
    setScene(patch) {
      scene = clampScene({ ...scene, ...patch });
      sceneTouched = true;
      touched = true;
      applyElement();
      void applyAll();
      scheduleSave();
      notify();
    },
    resetScene() {
      session.setScene({ ...DEFAULT_SCENE });
    },
    /** keep the pitch when the speed isn't 1×? */
    keepPitch: () => device.preservesPitch,
    setDevice(patch) {
      device = clampDevice({ ...device, ...patch });
      touched = true;
      store.set("audioDevice", device);
      if (deps.onPitch) deps.onPitch();
      void applyAll();
      notify();
    },
    resetDevice() {
      session.setDevice({ ...DEFAULT_DEVICE, eq: [...DEFAULT_DEVICE.eq] });
    },
    setOriginal(on) {
      original = on;
      touched = true;
      void applyAll();
      notify();
    },
    async probe() {
      if (probing) return;
      probing = true;
      actionError = null;
      notify();
      try {
        const probe = await runBackend({ mode: "audio_probe", scene_id: sceneId });
        if (disposed) return;
        info = { ...(info ?? emptyInfo()), probe };
      } catch (e) {
        if (disposed) return;
        actionError = e.message;
      }
      probing = false;
      notify();
    },
    async measure(stream) {
      if (measuring != null) return;
      measuring = stream;
      actionError = null;
      notify();
      try {
        const loudness = await runBackend({ mode: "audio_loudness", scene_id: sceneId, stream });
        if (disposed) return;
        info = { ...(info ?? emptyInfo()), loudness: { ...(info?.loudness ?? {}), [String(stream)]: loudness } };
      } catch (e) {
        if (disposed) return;
        actionError = e.message;
      }
      measuring = null;
      notify();
    },
    async normalize(targetLufs) {
      const stream = activeStream();
      if (!info?.loudness[String(stream)]) await session.measure(stream);
      const l = info?.loudness[String(stream)];
      if (!l || disposed) return;
      if (l.integrated == null) {
        actionError = t("This stream is silent: there is nothing to normalize.");
        return notify();
      }
      session.setScene({ gain: normalizeGain(l.integrated, targetLufs) });
    },
    activeStream,
    levels: () => (!disposed && graph && processing === "running" ? graph.levels() : null),
    load,
    dispose() {
      disposed = true;
      if (shared) shared.removeEventListener("statechange", onState);
      gestureCleanup?.();
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
        const want = { ...scene };
        void saveScene(sceneId, want).catch(() => undefined);
      }
      subscribers.clear();
      if (graph) graph.close();
    },
  };

  if (graph) processing = graph.state();
  void applyAll();
  void loadSettings();
  return session;
}

function emptyInfo() {
  return { settings: null, path: null, probe: null, loudness: {}, fileError: null, tools: { ffmpeg: null, ffprobe: null } };
}
