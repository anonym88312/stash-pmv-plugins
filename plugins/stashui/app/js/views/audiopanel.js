// The "Sound" section of the player's info bar, over a session of sceneaudio.js: what is saved for the scene (gain, loudness
// normalization, delay, channels), how this device should sound (profile, boost, balance, compressor, equalizer), a level
// meter, and the audio streams of the file.

import { store, toast } from "../ui.js";
import { t } from "../i18n.js";
import { html, raw, morph } from "../morph.js";
import {
  BOOST_RANGE, CHANNEL_MODES, channelFields, channelMode, clipRisk, COMPRESSOR_LEVELS, db, DELAY_RANGE, EQ_BANDS,
  EQ_PRESETS, EQ_RANGE, GAIN_RANGE, isNeutralScene, playedLoudness, presetOf, profileFields, profileOf, PROFILES, streamLabel, summary, TARGETS,
} from "../sceneaudio.js";

const svg = (body) =>
  raw(
    `<svg class="sa-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`,
  );

export const icons = {
  speaker: svg('<path d="M4 10v4h3l4 4V6L7 10z"/><path d="M15 9a4 4 0 0 1 0 6"/><path d="M18 6a8 8 0 0 1 0 12"/>'),
  meter: svg('<path d="M4 18V9M9 18V5M14 18v-8M19 18V7"/>'),
  reset: svg('<path d="M4 11a8 8 0 1 1 2.3 5.7"/><path d="M4 20v-7h7"/>'),
  check: svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>'),
  warn: svg('<path d="M12 3.5l9.5 16.5h-19z"/><path d="M12 10v4.5"/><path d="M12 17.5v.01"/>'),
  info: svg('<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5"/><path d="M12 8v.01"/>'),
  wand: svg('<path d="M4 20l10-10"/><path d="M14 4l1.5 3L19 8.5 15.5 10 14 13l-1.5-3L9 8.5 12.5 7z" fill="currentColor"/>'),
  spinner: raw('<span class="sa-spin" aria-hidden="true"></span>'),
};

const flag = (on, name) => (on ? ` ${name}` : "");
const hz = (f) => (f >= 1000 ? `${f / 1000}k` : String(f));
const lufs = (v) => (v == null ? t("silent") : `${v.toFixed(1)} LUFS`);
const dbtp = (v) => (v == null ? "—" : `${v.toFixed(1)} dBTP`);

// session: what openAudio() gave the player. Returns the cleanup; the session itself goes on.
export function mountAudioPanel(el, session) {
  let st = session.state();
  let target = store.get("audioTarget", TARGETS[0].lufs);
  let disposed = false;
  let raf = 0;
  let holdL = -Infinity;
  let holdR = -Infinity;
  let holdAt = 0;
  el.classList.add("sa-root");

  const unsubscribe = session.subscribe((s) => {
    st = s;
    paint();
    startMeter();
  });

  const paint = () => {
    if (!disposed) morph(el, view());
  };

  function view() {
    return html`${status()}${sceneSection()}${deviceSection()}${fileSection()}`;
  }

  function status() {
    const what = summary(st.scene, st.device);
    let note;
    switch (st.processing) {
      case "unavailable":
        note = html`<span class="sa-warn">${icons.warn} ${t("The settings are kept but can't be applied here: the browser has no Web Audio, or the video comes from another address.")}</span>`;
        break;
      case "waiting":
      case "suspended":
        note = html`<span class="sa-warn">${icons.info} ${t("Click anywhere or press play to start the audio processing (the browser wants a click first).")}</span>`;
        break;
      case "none":
        note = html`<span class="sa-dim">${t("Sound as recorded.")}</span>`;
        break;
      default:
        note = st.original ? html`<span class="sa-warn">${t("Playing the original for comparison.")}</span>` : what ? html`<span>${icons.speaker} ${what}</span>` : html`<span class="sa-dim">${t("Processing on, nothing changed yet.")}</span>`;
    }
    return html`<div class="sa-top">
      <div class="sa-status">${note}</div>
      <div class="sa-meter" data-morph="skip" title="${t("Output level, left and right")}"><canvas width="160" height="22"></canvas></div>
      <button type="button" class="sa-btn sa-btn-small${flag(st.original, " is-on")}" data-act="original" title="${t("Hear the untouched sound to compare")}"${flag(st.processing !== "running", "disabled")}>${st.original ? t("Back to processed") : t("Compare original")}</button>
    </div>`;
  }

  function sceneSection() {
    const s = st.scene;
    const mode = channelMode(s);
    const stream = session.activeStream();
    const loud = st.info?.loudness[String(stream)] ?? null;
    const after = playedLoudness(loud, s.gain);
    const canMeasure = !!st.info?.tools.ffmpeg && !st.info?.fileError;
    const measuring = st.measuring != null;
    const savedNote =
      st.saving === "saving" ? html`<span class="sa-dim">${t("Saving…")}</span>`
      : st.saving === "saved" ? html`<span class="sa-ok">${icons.check} ${t("Saved")}</span>`
      : st.saving === "error" ? html`<span class="sa-err" title="${st.saveError ?? ""}">${icons.warn} ${t("Not saved")}</span>`
      : "";
    return html`<section class="sa-section">
      <h4>${t("This scene")} <small class="sa-dim">${t("saved for every device")}</small> <span class="sa-saved">${savedNote}</span></h4>
      ${st.error ? html`<p class="sa-err">${icons.warn} ${st.error} <button type="button" class="sa-btn sa-btn-small" data-act="reload">${t("Try again")}</button></p>` : ""}
      ${st.info?.fileError ? html`<p class="sa-dim">${icons.warn} ${st.info.fileError} ${t("The saved settings still apply.")}</p>` : ""}
      <div class="sa-row sa-slide">
        <label class="sa-label" for="sa-gain">${t("Gain")}</label>
        <input id="sa-gain" type="range" min="${GAIN_RANGE[0]}" max="${GAIN_RANGE[1]}" step="0.5" value="${s.gain}" data-set="scene:gain" class="sa-range sa-range-centre">
        <output class="sa-value">${db(s.gain)}</output>
        <button type="button" class="sa-btn sa-btn-small sa-btn-ghost" data-act="set" data-arg="scene:gain=0" title="${t("Back to 0 dB")}"${flag(s.gain === 0, "disabled")}>${icons.reset}</button>
      </div>
      <div class="sa-row sa-loudness">
        <span class="sa-label">${t("Loudness")}</span>
        <span class="sa-loud">
          ${loud
            ? html`<b>${lufs(loud.integrated)}</b>${loud.range != null ? html` <span class="sa-dim">· ${t("range {n} LU", { n: loud.range.toFixed(1) })}</span>` : ""} <span class="sa-dim">· ${t("peak {n}", { n: dbtp(loud.truePeak) })}</span>${after != null && s.gain !== 0 ? html` <span class="sa-dim">${t("→ plays at")}</span> <b>${lufs(after)}</b>` : ""}`
            : measuring ? html`${icons.spinner} ${t("Measuring the whole file…")} <span class="sa-dim">${t("(a long video takes a minute or two)")}</span>`
            : html`<span class="sa-dim">${st.info?.probe && st.info.probe.streams.length > 1 ? t("not measured (stream {n})", { n: stream + 1 }) : t("not measured")}</span>`}
        </span>
        <span class="sa-actions">
          <select class="sa-select" data-set="panel:target" title="${t("Loudness to aim for")}">
            ${TARGETS.map((x) => html`<option value="${x.lufs}"${flag(x.lufs === target, "selected")}>${t(x.label)}</option>`)}
          </select>
          <button type="button" class="sa-btn sa-btn-small sa-btn-primary" data-act="normalize" title="${loud ? t("Sets the gain so this scene plays at the target loudness") : t("Measures the loudness, then sets the gain to reach the target")}"${flag(!canMeasure || measuring, "disabled")}>${icons.wand} ${t("Normalize")}</button>
          ${loud || measuring ? "" : html`<button type="button" class="sa-btn sa-btn-small" data-act="measure" data-arg="${stream}"${flag(!canMeasure, "disabled")}>${icons.meter} ${t("Measure")}</button>`}
        </span>
      </div>
      ${clipRisk(loud, s.gain) && st.device.compressor === "off" ? html`<p class="sa-warn sa-note">${icons.warn} ${t("At this gain the peaks go above −1 dBTP and will clip. Turn on the compressor below, or use less gain.")}</p>` : ""}
      ${!canMeasure && !st.loading ? html`<p class="sa-dim sa-note">${st.info?.fileError ? "" : t("ffmpeg wasn't found on the computer Stash runs on, so loudness can't be measured (Settings → Transcoding and FFmpeg).")}</p>` : ""}
      <div class="sa-row sa-slide">
        <label class="sa-label" for="sa-delay">${t("Delay")}</label>
        <input id="sa-delay" type="range" min="${DELAY_RANGE[0]}" max="${DELAY_RANGE[1]}" step="10" value="${s.delay}" data-set="scene:delay" class="sa-range">
        <output class="sa-value">${s.delay} ms</output>
        <button type="button" class="sa-btn sa-btn-small sa-btn-ghost" data-act="set" data-arg="scene:delay=0" title="${t("Back to 0")}"${flag(s.delay === 0, "disabled")}>${icons.reset}</button>
        <span class="sa-dim sa-hint" title="${t("Only a later audio is possible: the video can't be held back")}">${t("audio later than the picture")}</span>
      </div>
      <div class="sa-row sa-pick">
        <label class="sa-label" for="sa-channels">${t("Channels")}</label>
        <select id="sa-channels" class="sa-select" data-set="scene:channels">
          ${CHANNEL_MODES.map((m) => html`<option value="${m.id}"${flag(m.id === mode, "selected")}>${t(m.label)}</option>`)}
        </select>
        <span class="sa-dim sa-hint">${t(CHANNEL_MODES.find((m) => m.id === mode).hint)}</span>
      </div>
      ${trackSelect() ? html`<div class="sa-row sa-row-wrap sa-checks">${trackSelect()}</div>` : ""}
      <div class="sa-row sa-foot">
        <button type="button" class="sa-btn sa-btn-small" data-act="resetScene"${flag(isNeutralScene(s), "disabled")}>${icons.reset} ${t("Reset this scene")}</button>
        ${st.actionError ? html`<span class="sa-err">${icons.warn} ${st.actionError}</span>` : ""}
      </div>
    </section>`;
  }

  function trackSelect() {
    const streams = st.info?.probe?.streams ?? [];
    if (st.tracks == null || st.tracks < 2) return "";
    const options = Array.from({ length: st.tracks }, (_, i) => {
      const s = streams[i];
      return html`<option value="${i}"${flag(st.scene.track === i, "selected")}>${t("Track")} ${i + 1}${s ? `: ${streamLabel(s)}` : ""}</option>`;
    });
    return html`<label class="sa-check">${t("Track")} <select class="sa-select" data-set="scene:track"><option value=""${flag(st.scene.track == null, "selected")}>${t("File's default")}</option>${options}</select></label>`;
  }

  function deviceSection() {
    const d = st.device;
    const preset = presetOf(d.eq);
    const profile = profileOf(d);
    const plain = d.boost === 0 && d.compressor === "off" && preset === "flat";
    const profileId = profile ? profile.id : plain ? "none" : "custom";
    const level = COMPRESSOR_LEVELS.find((c) => c.id === d.compressor);
    const off = d.bypass;
    return html`<section class="sa-section${flag(off, " is-off")}">
      <h4>${t("This device")} <small class="sa-dim">${t("speakers or headphones; kept in this browser")}</small>
        <label class="sa-check sa-bypass"><input type="checkbox" data-set="device:bypass"${flag(off, "checked")}> ${t("Bypass")}</label></h4>
      <div class="sa-row sa-pick">
        <label class="sa-label" for="sa-profile">${t("Profile")}</label>
        <select id="sa-profile" class="sa-select" data-set="device:profile" title="${profile ? t(profile.hint) : t("Sets boost, equalizer and compressor together")}">
          <option value="none"${flag(profileId === "none", "selected")}>${t("None")}</option>
          ${PROFILES.map((p) => html`<option value="${p.id}" title="${t(p.hint)}"${flag(p.id === profileId, "selected")}>${t(p.label)}</option>`)}
          <option value="custom"${flag(profileId === "custom", "selected")} disabled>${t("Custom")}</option>
        </select>
      </div>${profile ? html`<p class="sa-dim sa-note">${t(profile.hint)}.</p>` : ""}
      <div class="sa-row sa-slide">
        <label class="sa-label" for="sa-boost">${t("Boost")}</label>
        <input id="sa-boost" type="range" min="${BOOST_RANGE[0]}" max="${BOOST_RANGE[1]}" step="0.5" value="${d.boost}" data-set="device:boost" class="sa-range">
        <output class="sa-value">${db(d.boost)}</output>
        <button type="button" class="sa-btn sa-btn-small sa-btn-ghost" data-act="set" data-arg="device:boost=0" title="${t("Back to 0")}"${flag(d.boost === 0, "disabled")}>${icons.reset}</button>
        <span class="sa-dim sa-hint">${t("on top of every scene's gain")}</span>
      </div>
      <div class="sa-row sa-slide">
        <label class="sa-label" for="sa-balance">${t("Balance")}</label>
        <input id="sa-balance" type="range" min="-1" max="1" step="0.05" value="${d.balance}" data-set="device:balance" class="sa-range sa-range-centre">
        <output class="sa-value">${d.balance === 0 ? t("centre") : `${d.balance < 0 ? "L" : "R"} ${Math.round(Math.abs(d.balance) * 100)}%`}</output>
        <button type="button" class="sa-btn sa-btn-small sa-btn-ghost" data-act="set" data-arg="device:balance=0" title="${t("Centre")}"${flag(d.balance === 0, "disabled")}>${icons.reset}</button>
      </div>
      <div class="sa-row sa-pick">
        <label class="sa-label" for="sa-comp">${t("Compressor")}</label>
        <select id="sa-comp" class="sa-select" data-set="device:compressor">
          ${COMPRESSOR_LEVELS.map((c) => html`<option value="${c.id}"${flag(c.id === d.compressor, "selected")}>${t(c.label)}</option>`)}
        </select>
        <span class="sa-dim sa-hint">${t(level.hint)}</span>
      </div>
      <div class="sa-row sa-pick">
        <label class="sa-label" for="sa-preset">${t("Equalizer")}</label>
        <select id="sa-preset" class="sa-select" data-set="device:preset">
          ${EQ_PRESETS.map((p) => html`<option value="${p.id}"${flag(p.id === preset, "selected")}>${t(p.label)}</option>`)}
          <option value="custom"${flag(preset === "custom", "selected")}>${t("Custom")}</option>
        </select>
        <button type="button" class="sa-btn sa-btn-small sa-btn-ghost" data-act="set" data-arg="device:preset=flat" title="${t("Flat")}"${flag(preset === "flat", "disabled")}>${icons.reset}</button>
      </div>
      <div class="sa-eq">
        ${EQ_BANDS.map((f, i) => html`<label class="sa-band" data-key="band-${f}">
          <span class="sa-band-hz">${hz(f)}</span>
          <input type="range" min="${EQ_RANGE[0]}" max="${EQ_RANGE[1]}" step="0.5" value="${d.eq[i]}" data-set="device:eq:${i}" class="sa-range sa-range-centre" title="${f} Hz">
          <span class="sa-band-db">${db(d.eq[i], 1)}</span>
        </label>`)}
      </div>
      <div class="sa-row sa-row-wrap sa-checks">
        <label class="sa-check"><input type="checkbox" data-set="device:preservesPitch"${flag(d.preservesPitch, "checked")}> ${t("Keep the pitch when the speed isn't 1×")}</label>
      </div>
      <div class="sa-row sa-foot">
        <button type="button" class="sa-btn sa-btn-small" data-act="resetDevice">${icons.reset} ${t("Reset this device")}</button>
      </div>
    </section>`;
  }

  function fileSection() {
    const info = st.info;
    const probe = info?.probe ?? null;
    const canProbe = !!info?.tools.ffprobe && !info?.fileError;
    let body;
    if (st.loading && !info) body = html`<p class="sa-dim">${t("Loading…")}</p>`;
    else if (probe) {
      body = probe.streams.length
        ? html`<ul class="sa-streams">${probe.streams.map((s) => streamRow(s, info?.loudness[String(s.index)] ?? null, probe.streams.length))}</ul>`
        : html`<p class="sa-dim">${t("The file has no audio stream.")}</p>`;
    } else if (st.probing) body = html`<p class="sa-dim">${icons.spinner} ${t("Reading the file…")}</p>`;
    else if (!canProbe) body = html`<p class="sa-dim">${info?.fileError ? "" : t("ffprobe wasn't found on the computer Stash runs on, so the streams can't be listed (Settings → Transcoding and FFmpeg).")}</p>`;
    else body = html`<p><button type="button" class="sa-btn sa-btn-small" data-act="probe">${icons.info} ${t("Read the file's audio streams")}</button></p>`;
    return html`<section class="sa-section">
      <h4>${t("File")} ${info?.path ? html`<small class="sa-dim sa-path" title="${info.path}">${info.path.split(/[\\/]/).pop()}</small>` : ""}</h4>
      ${body}
      ${probe && st.tracks == null && probe.streams.length > 1 ? html`<p class="sa-dim sa-note">${icons.info} ${t("The browser plays the file's default track; only Safari can switch tracks live.")}</p>` : ""}
    </section>`;
  }

  function streamRow(s, loud, total) {
    const measuring = st.measuring === s.index;
    const canMeasure = !!st.info?.tools.ffmpeg;
    return html`<li class="sa-stream" data-key="s-${s.index}">
      <span class="sa-stream-n">${total > 1 ? `${s.index + 1}` : ""}</span>
      <span class="sa-stream-label">${streamLabel(s)}${s.default && total > 1 ? html` <span class="sa-chip">${t("default")}</span>` : ""}${s.forced ? html` <span class="sa-chip">${t("forced")}</span>` : ""}</span>
      <span class="sa-stream-loud">${loud ? html`${lufs(loud.integrated)} <span class="sa-dim">· ${t("peak {n}", { n: dbtp(loud.truePeak) })}</span>` : measuring ? html`${icons.spinner} ${t("measuring…")}` : html`<button type="button" class="sa-btn sa-btn-small sa-btn-ghost" data-act="measure" data-arg="${s.index}"${flag(!canMeasure || st.measuring != null, "disabled")}>${icons.meter} ${t("Measure")}</button>`}</span>
    </li>`;
  }

  // --- the level meter

  function startMeter() {
    if (raf || disposed) return;
    if (!session.levels()) return;
    raf = requestAnimationFrame(drawMeter);
  }

  function drawMeter() {
    raf = 0;
    if (disposed) return;
    const canvas = el.querySelector(".sa-meter canvas");
    const levels = session.levels();
    const ctx = canvas?.getContext?.("2d");
    if (!canvas || !ctx || !levels) return;
    const now = Date.now();
    if (levels.left >= holdL || now - holdAt > 1200) holdL = levels.left;
    if (levels.right >= holdR || now - holdAt > 1200) holdR = levels.right;
    if (now - holdAt > 1200) holdAt = now;
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    const x = (dbValue) => Math.max(0, Math.min(w, ((dbValue + 60) / 60) * w));
    const bar = (y, value, hold) => {
      ctx.fillStyle = "rgba(128,128,128,0.25)";
      ctx.fillRect(0, y, w, 8);
      if (isFinite(value)) {
        ctx.fillStyle = value > -1 ? "#e5484d" : value > -8 ? "#e8a33d" : "#3fb37f";
        ctx.fillRect(0, y, x(value), 8);
      }
      if (isFinite(hold)) {
        ctx.fillStyle = hold > -1 ? "#e5484d" : "rgba(255,255,255,0.8)";
        ctx.fillRect(Math.max(0, x(hold) - 2), y, 2, 8);
      }
    };
    bar(2, levels.left, holdL);
    bar(12, levels.right, holdR);
    raf = requestAnimationFrame(drawMeter);
  }

  // --- events

  function applySet(name, raw, checked) {
    const [who, key, idx] = name.split(":");
    if (who === "scene") {
      if (key === "gain" || key === "delay") session.setScene({ [key]: Number(raw) });
      else if (key === "channels") session.setScene(channelFields(raw));
      else if (key === "track") session.setScene({ track: raw === "" ? null : Number(raw) });
    } else if (who === "device") {
      if (key === "boost" || key === "balance") session.setDevice({ [key]: Number(raw) });
      else if (key === "bypass" || key === "preservesPitch") session.setDevice({ [key]: checked });
      else if (key === "compressor") session.setDevice({ compressor: raw });
      else if (key === "profile") {
        const p = PROFILES.find((x) => x.id === raw);
        session.setDevice(p ? profileFields(p) : { boost: 0, eq: EQ_BANDS.map(() => 0), compressor: "off" });
      } else if (key === "preset") {
        const p = EQ_PRESETS.find((x) => x.id === raw);
        if (p) session.setDevice({ eq: [...p.bands] });
      } else if (key === "eq") {
        const eq = [...st.device.eq];
        eq[Number(idx)] = Number(raw);
        session.setDevice({ eq });
      }
    } else if (who === "panel" && key === "target") {
      target = Number(raw);
      store.set("audioTarget", target);
      paint();
    }
  }

  const onInput = (e) => {
    const ctl = (e.target).closest("[data-set]");
    if (!ctl) return;
    // ranges apply live on input; checkboxes and selects on change (both events fire for them, once is enough)
    const isRange = ctl instanceof HTMLInputElement && ctl.type === "range";
    if (e.type === "input" ? !isRange : isRange) return;
    applySet(ctl.dataset.set, ctl.value, ctl instanceof HTMLInputElement && ctl.checked);
  };

  const onClick = (e) => {
    const target_ = (e.target).closest("[data-act]");
    const act = target_?.dataset.act;
    const arg = target_?.dataset.arg ?? "";
    switch (act) {
      case "set": {
        const [name, value] = arg.split("=");
        return applySet(name, value, false);
      }
      case "original":
        return session.setOriginal(!st.original);
      case "resetScene":
        return session.resetScene();
      case "resetDevice":
        return session.resetDevice();
      case "reload":
        return void session.load();
      case "probe":
        return void session.probe();
      case "measure":
        return void session.measure(Number(arg));
      case "normalize":
        return void session.normalize(target).then(() => {
          const s = session.state();
          if (!s.actionError && s.info?.loudness[String(session.activeStream())]) toast(t("Gain set to {gain} for {n} LUFS", { gain: db(s.scene.gain), n: target }), "ok");
          else if (s.actionError) toast(s.actionError, "error");
        });
    }
  };

  el.addEventListener("input", onInput);
  el.addEventListener("change", onInput);
  el.addEventListener("click", onClick);
  paint();
  startMeter();
  void session.load();

  return () => {
    disposed = true;
    unsubscribe();
    if (raf) cancelAnimationFrame(raf);
    el.removeEventListener("input", onInput);
    el.removeEventListener("change", onInput);
    el.removeEventListener("click", onClick);
  };
}
