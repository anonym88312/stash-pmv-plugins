// Transcodes: the small pieces and the options form that the page and the player's info bar share.

import { t } from "../i18n.js";
import { html, raw } from "../morph.js";
import { CATEGORIES, MODE_LABEL, percent } from "../transcodes.js";

const svg = (body, extra = "") =>
  raw(
    `<svg class="tc-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"${extra}>${body}</svg>`,
  );

export const icons = {
  play: svg('<path d="M7 4.5v15l12-7.5z" fill="currentColor"/>'),
  pause: svg('<rect x="6" y="5" width="4" height="14" rx="1" fill="currentColor"/><rect x="14" y="5" width="4" height="14" rx="1" fill="currentColor"/>'),
  stop: svg('<rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor"/>'),
  skip: svg('<path d="M5 5l9 7-9 7z" fill="currentColor"/><path d="M18 5v14"/>'),
  refresh: svg('<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>'),
  check: svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>'),
  warn: svg('<path d="M12 3.5l9.5 16.5h-19z"/><path d="M12 10v4.5"/><path d="M12 17.5v.01"/>'),
  trash: svg('<path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M6.5 7l1 13h9l1-13"/>'),
  film: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4"/>'),
  disk: svg('<ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6"/><path d="M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/>'),
  bolt: svg('<path d="M13 3L5 14h6l-1 7 8-11h-6z"/>'),
  clock: svg('<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>'),
  info: svg('<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5"/><path d="M12 8v.01"/>'),
  close: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
  chevron: svg('<path d="M9 6l6 6-6 6"/>'),
  up: svg('<path d="M6 14l6-6 6 6"/>'),
  down: svg('<path d="M6 10l6 6 6-6"/>'),
  search: svg('<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>'),
  transcode: svg('<path d="M4 8h12l-3-3"/><path d="M20 16H8l3 3"/>'),
  broom: svg('<path d="M14 4l6 6"/><path d="M4 20l7-7"/><path d="M11 13l-3-3 6-6 6 6-6 6z"/>'),
};

/** An attribute that is there or isn't (for `checked`, `selected`, `disabled`). */
export const flag = (on, name) => (on ? raw(` ${name}`) : "");

export const bar = (fraction, extra = "") =>
  html`<div class="tc-bar ${extra}" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(fraction * 100)}"><i style="width:${percent(fraction)}"></i></div>`;

export const modeBadge = (mode) =>
  mode ? html`<span class="tc-badge tc-m-${mode}">${t(MODE_LABEL[mode])}</span>` : html`<span class="tc-badge">—</span>`;

export const categoryBadge = (c) => {
  const info = CATEGORIES[c];
  const kind = c === "container" ? "remux" : c === "audio" ? "audio" : c === "video" ? "encode" : c === "ok" ? "ok" : "";
  return html`<span class="tc-badge tc-m-${kind}" title="${t(info.hint)}">${t(info.label)}</span>`;
};

export const chip = (text, title = "") => html`<span class="tc-chip" title="${title}">${text}</span>`;

export function segmented(act, value, options, title = "") {
  return html`<div class="tc-seg" role="group" title="${title}">${options.map(
    ([v, label]) => html`<button type="button" class="${v === value ? "is-on" : ""}" data-act="${act}" data-arg="${v}" aria-pressed="${String(v === value)}">${label}</button>`,
  )}</div>`;
}

export function select(name, value, options) {
  return html`<select data-change="${name}">${options.map(
    ([v, label]) => html`<option value="${v}"${flag(v === value, "selected")}>${label}</option>`,
  )}</select>`;
}

// ---------- The options of a run ----------
// data-act="quality" and data-change="opt:<name>" are handled by the host, through applyQuality / applyOptionChange.

export const QUALITY_PRESETS = [
  { id: "fast", label: "Small & quick", hint: "Smaller files, a little softer. The quickest.", crf: 26, preset: "superfast" },
  { id: "balanced", label: "Balanced", hint: "What Stash makes by itself.", crf: 23, preset: "superfast" },
  { id: "high", label: "High quality", hint: "Close to the original; bigger and slower.", crf: 19, preset: "veryfast" },
];

export function qualityOf(o) {
  return QUALITY_PRESETS.find((p) => p.crf === o.crf && p.preset === o.preset)?.id ?? "custom";
}

export const SIZE_CHOICES = [
  [0, "Original size"],
  [1080, "1080p at most"],
  [720, "720p at most"],
  [480, "480p at most"],
  [360, "360p at most"],
];

export const PRESET_CHOICES = ["ultrafast", "superfast", "veryfast", "faster", "fast", "medium", "slow"];
export const AUDIO_CHOICES = [96, 128, 192, 256, 320];

export function field(label, control, hint = "") {
  return html`<label class="tc-field"><span>${label}</span>${control}${hint ? html`<small class="tc-dim">${hint}</small>` : ""}</label>`;
}

export const check = (name, on, label, hint = "") =>
  html`<label class="tc-check"><input type="checkbox" data-change="opt:${name}"${flag(on, "checked")} /><span>${label}${hint ? html`<small class="tc-dim">${hint}</small>` : ""}</span></label>`;

export function optionsFields(o, info, advanced, scope) {
  const quality = qualityOf(o);
  const sizes = SIZE_CHOICES.some(([v]) => v === o.maxHeight) ? SIZE_CHOICES : [...SIZE_CHOICES, [o.maxHeight, t("{n}p at most", { n: o.maxHeight })]];
  return html`<div class="tc-form">
      <div class="tc-field tc-field-wide"><span>${t("Quality")}</span>
        <div class="tc-seg">${QUALITY_PRESETS.map((p) => html`<button type="button" class="${quality === p.id ? "is-on" : ""}" data-act="quality" data-arg="${p.id}" title="${t(p.hint)}">${t(p.label)}</button>`)}
          <button type="button" class="${quality === "custom" ? "is-on" : ""}" data-act="quality" data-arg="custom">${t("Custom")}</button></div>
        <small class="tc-dim">${quality === "custom" ? `x264 CRF ${o.crf}, ${o.preset}.` : t(QUALITY_PRESETS.find((p) => p.id === quality).hint)} ${t("Only applies to video that has to be re-encoded.")}</small></div>
      ${field(t("Size"), select("opt:maxHeight", String(o.maxHeight), sizes.map(([v, l]) => [String(v), t(l)])), t("Larger videos are scaled down (and so re-encoded)."))}
      ${info.encoders.length > 1 ? field(t("Encoder"), select("opt:encoder", o.encoder, info.encoders.map((e) => [e.id, e.label + (e.hardware ? ` (${t("hardware")})` : "")]))) : ""}
      ${scope.batch ? field(t("Files at once"), select("opt:parallel", String(o.parallel), [1, 2, 3, 4].map((n) => [String(n), n === 1 ? t("1 (one after another)") : String(n)])), o.parallel > 1 ? t("More than one file at once helps remuxing, not x264, which already uses every core.") : "") : ""}
    </div>

    <details class="tc-adv"${flag(advanced, "open")}>
      <summary>${t("More options")}</summary>
      <div class="tc-form">
        ${field(t("x264 speed"), select("opt:preset", o.preset, PRESET_CHOICES.map((p) => [p, p])), t("Slower is smaller at the same quality."))}
        ${field(t("Quality (CRF)"), html`<input type="number" min="0" max="51" step="1" value="${o.crf}" data-change="opt:crf" />`, t("Lower is better and bigger. 18–28 is the useful range."))}
        ${field(t("Audio bitrate"), select("opt:audioBitrate", String(o.audioBitrate), AUDIO_CHOICES.map((n) => [String(n), `${n} kbit/s`])), t("When the sound has to be re-encoded to AAC."))}
        ${scope.batch ? field(t("When a scene fails"), select("opt:onError", o.onError, [["continue", t("Go on with the others")], ["stop", t("Stop the run")]])) : ""}
      </div>
      ${scope.batch ? check("overwrite", o.overwrite, t("Make transcodes that already exist again")) : ""}
      ${check("keepHevc", o.keepHevc, t("Keep HEVC video as it is"), t("Remux it into the MP4 instead of re-encoding. Only for devices that play HEVC."))}
      ${check("forceVideo", o.forceVideo, t("Re-encode all video"), t("Even H.264 that could be copied, e.g. to shrink it or fix a broken stream."))}
      ${check("lowPriority", o.lowPriority, t("Low priority"), t("Runs ffmpeg at a lower CPU priority so the server stays responsive."))}
      ${check("useStashArgs", o.useStashArgs, t("Use Stash's FFmpeg arguments"), info.stash.inputArgs.length || info.stash.outputArgs.length ? `${info.stash.inputArgs.join(" ") || "–"} · ${info.stash.outputArgs.join(" ") || "–"}` : t("Stash has none set."))}
    </details>`;
}

/** A quality preset button: its CRF and x264 preset, or null for "Custom" (open the advanced options). */
export function applyQuality(o, presetId) {
  const p = QUALITY_PRESETS.find((x) => x.id === presetId);
  return p ? { ...o, crf: p.crf, preset: p.preset } : null;
}

/** A changed `opt:<name>` control: checkboxes as booleans, numbers as numbers. */
export function applyOptionChange(o, name, el) {
  const key = name;
  const cur = o[key];
  const value = el instanceof HTMLInputElement && el.type === "checkbox" ? el.checked : typeof cur === "number" ? Number(el.value) : el.value;
  return { ...o, [key]: value };
}
