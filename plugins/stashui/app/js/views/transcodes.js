// Transcodes (Manage): which videos a browser can't play, making transcodes of them in one Stash job, following and
// steering the runs, and what the transcodes take on the disk. The logic is ../transcodes.js, the work transcodes.py.

import { store, toast, errorToast, confirmDialog } from "../ui.js";
import { t, locale } from "../i18n.js";
import { html, morph } from "../morph.js";
import {
  ago, applyFilter, backend, batchDuration, batchProgress, buildRows, bytes, CATEGORIES, change, clock, codecName,
  containerName, defaultSpeeds, deviceHevcOk, estimate, eta, facets, findJob, isLive, itemEta, jobs, learnSpeeds,
  loadFilter, loadLibrary, loadOptions, MODE_LABEL, MODES, newBatchId, orphans, outcome, percent, pickBatch, planMode,
  REASONS, resolution, saveFilter, saveHevc, saveOptions, span, speed, startBatch, stateLabel, statusOf, summarize,
} from "../transcodes.js";
import {
  applyOptionChange, applyQuality, bar, categoryBadge, chip, flag, icons, modeBadge, optionsFields, segmented, select,
} from "./transcodeparts.js";

const PAGE_SIZE = 100;
const sceneUrl = (id) => `#/scene/${id}`;
const num = (n) => n.toLocaleString(locale());
const scenes = (n) => (n === 1 ? t("1 scene") : t("{n} scenes", { n: num(n) }));
const transcodesN = (n) => (n === 1 ? t("1 transcode") : t("{n} transcodes", { n: num(n) }));

// Values the views derive from the state: cached, because the page re-renders
// every poll and the library can be tens of thousands of rows.

const caches = new WeakMap();

function derive(s) {
  const { filter } = s;
  let last = caches.get(s) ?? null;
  const key = JSON.stringify(filter);
  if (!last || last.rows !== s.rows || last.filterKey !== key) {
    const filtered = applyFilter(s.rows, filter);
    const base = last && last.rows === s.rows ? last : null;
    last = {
      rows: s.rows,
      filterKey: key,
      filtered,
      summary: base?.summary ?? summarize(s.rows),
      facets: base?.facets ?? facets(s.rows.filter((r) => r.category !== "ok" && r.category !== "unknown" && !r.transcode)),
      transcodes: s.transcodes,
      orphans: base?.orphans ?? [],
      byHash: base?.byHash ?? new Map(s.rows.filter((r) => r.hash).map((r) => [r.hash.toLowerCase(), r])),
    };
    last.orphans = s.transcodes ? orphans(s.transcodes.files, s.rows) : [];
    caches.set(s, last);
  } else if (last.transcodes !== s.transcodes) {
    last.transcodes = s.transcodes;
    last.orphans = s.transcodes ? orphans(s.transcodes.files, s.rows) : [];
  }

  const live = new Map();
  for (const b of s.batches) {
    if (!isLive(b)) continue;
    for (const it of s.items.get(b.id)?.items ?? []) {
      if (it.state === "queued") live.set(it.sceneId, { state: "queued", progress: 0, batchId: b.id });
    }
    for (const it of b.running) live.set(it.sceneId, { state: "running", progress: it.progress, batchId: b.id });
  }
  // Before the whole library is read, every transcode looks like one without a scene
  const complete = !!s.scenes && !s.loading && !s.libraryError;
  return { summary: last.summary, filtered: last.filtered, facets: last.facets, live, complete, orphans: complete ? last.orphans : [], byHash: last.byHash };
}

// ---------- Library ----------
const sorts = () => [
  ["path", t("Path")],
  ["title", t("Title")],
  ["size", t("Size")],
  ["duration", t("Duration")],
  ["height", t("Resolution")],
  ["reason", t("Work needed")],
  ["transcode", t("Transcode size")],
];

function libraryView(s, d) {
  if (s.loading && !s.rows.length) return loadingView(s);
  if (s.libraryError && !s.rows.length) {
    return html`<div class="tc-empty"><p class="tc-err">${s.libraryError}</p><button type="button" class="tc-btn" data-act="refresh">${t("Try again")}</button></div>`;
  }
  if (!s.rows.length) {
    return html`<div class="tc-empty"><p>${t("There are no scenes in your library yet.")}</p></div>`;
  }
  return html`${overview(s, d)}${reasonCards(s, d)}${toolbar(s, d)}${table(s, d)}`;
}

function loadingView(s) {
  const { loaded, total } = s.loading ?? { loaded: 0, total: 0 };
  return html`<div class="tc-empty">
    <p>${t("Reading your library…")}</p>
    ${bar(total ? loaded / total : 0)}
    <p class="tc-dim">${total ? t("{n} of {total} scenes", { n: num(loaded), total: num(total) }) : "…"}</p>
  </div>`;
}

function overview(s, d) {
  const { summary: m } = d;
  const info = s.info;
  const disk = s.transcodes?.disk ?? info?.disk;
  const used = disk?.total && disk.free != null ? 1 - disk.free / disk.total : 0;
  const share = m.total ? m.ok.count / m.total : 0;
  const reasonBar = html`<div class="tc-stack" title="${t("Work needed")}">${REASONS.map((r) => {
    const n = m.needs.byReason[r].count;
    return n ? html`<i class="tc-m-${CATEGORIES[r].mode}" style="flex:${n}" title="${t(CATEGORIES[r].label)}: ${n}"></i>` : "";
  })}</div>`;
  return html`<section class="tc-cards">
    <button type="button" class="tc-card tc-card-needs${s.filter.status === "needs" ? " is-on" : ""}" data-act="status" data-arg="needs">
      <span class="tc-card-label">${icons.warn} ${t("Needs a transcode")}</span>
      <strong>${m.needs.count.toLocaleString(locale())}</strong>
      <span class="tc-dim">${m.needs.count ? `${bytes(m.needs.size)} · ${t("{time} of video", { time: span(m.needs.duration) })}` : t("Nothing to do")}</span>
      ${m.needs.count ? reasonBar : ""}
    </button>
    <button type="button" class="tc-card tc-card-done${s.filter.status === "done" ? " is-on" : ""}" data-act="status" data-arg="done">
      <span class="tc-card-label">${icons.check} ${t("Transcoded")}</span>
      <strong>${m.done.count.toLocaleString(locale())}</strong>
      <span class="tc-dim">${t("{size} on disk", { size: bytes(m.done.transcodeSize) })}${m.done.size ? ` · ${t("{change} to the originals", { change: change(m.done.size, m.done.transcodeSize) })}` : ""}</span>
    </button>
    <button type="button" class="tc-card${s.filter.status === "ok" ? " is-on" : ""}" data-act="status" data-arg="ok">
      <span class="tc-card-label">${icons.play} ${t("Plays as it is")}</span>
      <strong>${m.ok.count.toLocaleString(locale())}</strong>
      <span class="tc-dim">${t("{n} of your library", { n: percent(share) })}${m.unknown.count ? ` · ${t("{n} unknown", { n: m.unknown.count })}` : ""}</span>
    </button>
    <div class="tc-card tc-card-static">
      <span class="tc-card-label">${icons.disk} ${t("Free space")}</span>
      <strong>${disk?.free != null ? bytes(disk.free) : "—"}</strong>
      <span class="tc-dim">${disk?.total ? t("of {size}", { size: bytes(disk.total) }) : t("unknown")}${s.transcodes ? ` · ${t("transcodes use {size}", { size: bytes(s.transcodes.files.reduce((a, f) => a + f.size, 0)) })}` : ""}</span>
      ${disk?.total ? bar(used, used > 0.9 ? "is-danger" : "") : ""}
    </div>
  </section>`;
}

/** One card per kind of work: what it is, how many, about how long, and a button to do all of it. */
function reasonCards(s, d) {
  const m = d.summary.needs;
  if (!m.count || !s.options) return html``;
  return html`<section class="tc-reasons">${REASONS.map((r) => {
    const sum = m.byReason[r];
    const info = CATEGORIES[r];
    const rows = s.rows.filter((x) => x.category === r && !x.transcode);
    const est = estimate(rows, s.options, s.speeds);
    const on = s.filter.reason === r && s.filter.status === "needs";
    return html`<div class="tc-reason tc-m-${info.mode}${on ? " is-on" : ""}${sum.count ? "" : " is-empty"}">
      <button type="button" class="tc-reason-head" data-act="reason" data-arg="${r}" title="${t("Show only these")}">
        <span class="tc-badge tc-m-${info.mode}">${t(info.label)}</span>
        <strong>${sum.count.toLocaleString(locale())}</strong>
      </button>
      <p class="tc-dim">${t(info.hint)}</p>
      <div class="tc-reason-foot">
        <span class="tc-dim">${sum.count ? html`${bytes(sum.size)} · ${t("{time} of video", { time: span(sum.duration) })}<br />${t("takes about {time}", { time: span(est.seconds) })}` : t("None")}</span>
        <button type="button" class="tc-btn tc-btn-small"${flag(!sum.count, "disabled")} data-act="start-reason" data-arg="${r}">${icons.play} ${sum.count ? t("Do all {n}", { n: sum.count }) : t("Do all")}</button>
      </div>
    </div>`;
  })}</section>`;
}

function toolbar(s, d) {
  const f = s.filter;
  // (the chosen one stays in the menu when nothing is left of it, or the filter couldn't be taken off)
  const withChosen = (list, chosen) => (!chosen || list.some(([v]) => v === chosen) ? list : [...list, [chosen, 0]]);
  const codecs = [["", t("Any video codec")], ...withChosen(d.facets.codecs, f.codec).map(([c, n]) => [c, `${codecName(c)} (${n})`])];
  const containers = [["", t("Any container")], ...withChosen(d.facets.containers, f.container).map(([c, n]) => [c, `${containerName(c)} (${n})`])];
  return html`<div class="tc-toolbar">
    <label class="tc-search">${icons.search}<input type="search" placeholder="${t("Search title, path or studio")}" value="${f.q}" data-input="q" /></label>
    ${segmented("status", f.status, [["needs", t("Needs")], ["done", t("Transcoded")], ["ok", t("Plays")], ["all", t("All")]], t("Which scenes to list"))}
    ${select("codec", f.codec, codecs)}
    ${select("container", f.container, containers)}
    ${select("sort", f.sort, sorts())}
    <button type="button" class="tc-btn tc-btn-icon" data-act="dir" title="${f.dir === "asc" ? t("Ascending") : t("Descending")}">${f.dir === "asc" ? icons.up : icons.down}</button>
    <label class="tc-switch" title="${t("Remux HEVC instead of re-encoding it. Turn on if your browsers or devices play HEVC (Safari, Chrome with hardware decoding, …).")}">
      <input type="checkbox" data-change="hevc"${flag(s.hevcOk, "checked")} /> ${t("HEVC plays on my devices")}
    </label>
  </div>`;
}

function table(s, d) {
  const rows = d.filtered;
  const shown = rows.slice(0, Math.max(s.shown, PAGE_SIZE));
  const selectedHere = rows.filter((r) => s.selected.has(r.id)).length;
  const allShown = shown.length > 0 && shown.every((r) => s.selected.has(r.id));
  if (!rows.length) {
    return html`<div class="tc-empty">${s.filter.status === "needs" && !s.filter.q && !s.filter.codec && !s.filter.container && s.filter.reason === "all"
      ? html`<p class="tc-ok-big">${icons.check} ${t("Every video in your library plays as it is.")}</p>`
      : html`<p>${t("No scenes match.")}</p>`}</div>`;
  }
  return html`<div class="tc-tablewrap">
    <table class="tc-table">
      <thead><tr>
        <th class="tc-c-check"><input type="checkbox" data-act="select-shown" title="${t("Select the {n} listed", { n: shown.length })}"${flag(allShown, "checked")} /></th>
        <th>${t("Scene")}</th><th>${t("Video")}</th><th>${t("Audio")}</th><th>${t("Container")}</th><th class="tc-num">${t("Length")}</th><th class="tc-num">${t("Size")}</th><th>${t("Needs")}</th><th>${t("Transcode")}</th><th></th>
      </tr></thead>
      <tbody>${shown.map((r) => row(s, d, r))}</tbody>
    </table>
  </div>
  <div class="tc-tablefoot">
    <span class="tc-dim">${t("Showing {n} of {total}", { n: num(shown.length), total: num(rows.length) })}${selectedHere ? ` · ${t("{n} selected", { n: num(selectedHere) })}` : ""}</span>
    ${shown.length < rows.length ? html`<button type="button" class="tc-btn" data-act="more">${t("Show {n} more", { n: Math.min(PAGE_SIZE, rows.length - shown.length) })}</button>` : ""}
    ${selectedHere < rows.length ? html`<button type="button" class="tc-btn" data-act="select-matching">${t("Select all {n}", { n: num(rows.length) })}</button>` : ""}
  </div>`;
}

function row(s, d, r) {
  const status = statusOf(r);
  const sel = s.selected.has(r.id);
  const live = d.live.get(r.id);
  let tc;
  if (live?.state === "running") tc = html`<span class="tc-live">${t("Transcoding")} ${percent(live.progress)}</span>${bar(live.progress, "tc-bar-thin")}`;
  else if (live) tc = html`<span class="tc-badge tc-m-queued">${t("Queued")}</span>`;
  else if (r.transcode) tc = html`<span title="${r.hash}.mp4">${bytes(r.transcode.size)}</span> <span class="tc-dim">${change(r.size, r.transcode.size)}</span>`;
  else tc = html`<span class="tc-dim">—</span>`;
  const mode = s.options ? planMode(r, s.options) : null;
  return html`<tr data-key="${r.id}" class="${sel ? "is-sel" : ""}${status === "done" ? " is-done" : ""}">
    <td class="tc-c-check"><input type="checkbox" data-act="select" data-arg="${r.id}"${flag(sel, "checked")} /></td>
    <td class="tc-c-title"><a href="${sceneUrl(r.id)}" class="tc-title" title="${r.path}">${r.title}</a>
      <div class="tc-dim tc-path" title="${r.path}">${r.studio ? html`${r.studio} · ` : ""}${r.path.split(/[\\/]/).pop()}</div></td>
    <td>${chip(codecName(r.vcodec))} <span class="tc-dim">${resolution(r.width, r.height)}</span></td>
    <td>${chip(codecName(r.acodec), r.acodec ? "" : t("No sound"))}</td>
    <td>${chip(containerName(r.container))}</td>
    <td class="tc-num">${clock(r.duration)}</td>
    <td class="tc-num">${bytes(r.size)}</td>
    <td>${categoryBadge(r.category)}</td>
    <td class="tc-c-tc">${tc}</td>
    <td class="tc-c-act">${!r.transcode && !live && r.category !== "unknown" && r.hash ? html`<button type="button" class="tc-btn tc-btn-small" data-act="start-row" data-arg="${r.id}" title="${mode ? t(MODE_LABEL[mode]) : ""}">${icons.play} ${t("Transcode")}</button>` : ""}</td>
  </tr>`;
}

/** The bar that appears while scenes are selected. */
function selectionBar(s) {
  if (!s.selected.size || s.tab !== "library") return html``;
  const rows = s.rows.filter((r) => s.selected.has(r.id));
  const size = rows.reduce((a, r) => a + r.size, 0);
  const media = rows.reduce((a, r) => a + r.duration, 0);
  return html`<div class="tc-selbar" role="region" aria-label="${t("Selection")}">
    <span><strong>${scenes(rows.length)}</strong> · ${bytes(size)} · ${t("{time} of video", { time: span(media) })}</span>
    <button type="button" class="tc-btn tc-btn-primary" data-act="start-selected">${icons.play} ${t("Transcode…")}</button>
    <button type="button" class="tc-btn" data-act="clear">${t("Clear")}</button>
  </div>`;
}

// ---------- Activity ----------
const RESULTS = 10;
const QUEUE = 8;

function activityView(s) {
  const b = pickBatch(s.batches, s.batchId);
  if (!b) {
    return html`<div class="tc-empty">
      <p class="tc-big">${icons.transcode}</p>
      <p>${t("Nothing has been transcoded yet.")}</p>
      <p class="tc-dim">${t("Pick scenes on the Library tab. Progress, speed and results show up here.")}</p>
      <button type="button" class="tc-btn tc-btn-primary" data-act="tab" data-arg="library">${t("Go to the Library")}</button>
    </div>`;
  }
  const items = s.items.get(b.id)?.items ?? [];
  const now = Date.now() / 1000 + s.clockSkew;
  return html`${hero(s, b, now)}${b.error ? html`<p class="tc-err">${b.error}</p>` : ""}${running(b, now)}${queued(s, b, items)}${results(s, b, items)}${history(s, b)}`;
}

function hero(s, b, now) {
  const live = isLive(b);
  const job = findJob(s.queue, b);
  const stopping = s.stopping.has(b.id);
  const c = b.counts;
  const todo = b.total - c.skipped;
  const left = eta(b);
  const written = b.bytesOut + b.running.reduce((a, it) => a + (it.outSize ?? 0), 0);
  const p = batchProgress(b);
  return html`<section class="tc-hero tc-state-${b.state}${b.paused ? " is-paused" : ""}">
    <div class="tc-hero-head">
      <div>
        <span class="tc-badge tc-s-${b.paused ? "paused" : b.state}">${stopping && live ? t("Stopping…") : stateLabel(b)}</span>
        <strong class="tc-hero-title">${scenes(b.total)}</strong>
        <span class="tc-dim">· ${b.startedAt ? t("started {ago}", { ago: ago(b.startedAt, now) }) : t("queued {ago}", { ago: ago(b.createdAt, now) })}</span>
      </div>
      <div class="tc-hero-actions">
        ${b.state === "running" && s.info?.canPause ? html`<button type="button" class="tc-btn" data-act="${b.paused ? "resume" : "pause"}" data-arg="${b.id}">${b.paused ? icons.play : icons.pause} ${b.paused ? t("Resume") : t("Pause")}</button>` : ""}
        ${live ? html`<button type="button" class="tc-btn tc-btn-danger" data-act="stop" data-arg="${b.id}" ${flag(stopping, "disabled")}>${icons.stop} ${t("Stop")}</button>` : ""}
        ${!live && c.failed ? html`<button type="button" class="tc-btn tc-btn-primary" data-act="retry" data-arg="${b.id}">${icons.refresh} ${t("Retry {n} failed", { n: c.failed })}</button>` : ""}
      </div>
    </div>
    ${b.state === "queued"
      ? html`<p class="tc-dim">${t("Waiting for other Stash jobs to finish. Stash runs one job at a time (Tasks).")}</p>`
      : html`${bar(p, b.paused ? "is-paused" : "")}
        <div class="tc-hero-line"><strong>${percent(p)}</strong><span>${t("{n} of {total} scenes", { n: c.done, total: todo })}${c.failed ? html` · <span class="tc-err">${t("{n} failed", { n: c.failed })}</span>` : ""}${c.skipped ? ` · ${t("{n} skipped", { n: c.skipped })}` : ""}</span></div>`}
    <dl class="tc-stats">
      <div><dt>${icons.clock} ${t("Working")}</dt><dd>${live ? span(b.activeSeconds) : span(batchDuration(b))}</dd></div>
      <div><dt>${icons.clock} ${t("Left")}</dt><dd>${live ? (b.paused ? t("paused") : left != null ? t("about {time}", { time: span(left) }) : b.state === "queued" ? "—" : t("working it out…")) : "—"}</dd></div>
      <div><dt>${icons.bolt} ${t("Speed")}</dt><dd>${live && !b.paused ? t("{n} real time", { n: speed(b.speed) }) : "—"}</dd></div>
      <div><dt>${icons.disk} ${t("Written")}</dt><dd>${bytes(written)}</dd></div>
      <div><dt>${icons.film} ${t("Sources")}</dt><dd>${bytes(b.bytesIn)} <span class="tc-dim">${b.bytesIn ? change(b.bytesIn, b.bytesOut) : ""}</span></dd></div>
    </dl>
    ${live && !job && b.state === "running" ? html`<p class="tc-dim">${t("Stash's job for this run wasn't found, so it can't be stopped from here (Tasks).")}</p>` : ""}
  </section>`;
}

function running(b, now) {
  if (!b.running.length) return html``;
  return html`<section><h3 class="tc-h">${t("Now")}</h3><div class="tc-runs">${b.running.map((it) => {
    const left = itemEta(it);
    return html`<article class="tc-run${b.paused ? " is-paused" : ""}" data-key="${it.sceneId}">
      <header><a href="${sceneUrl(it.sceneId)}" class="tc-title" title="${it.path}">${it.title}</a>${modeBadge(it.mode)}</header>
      ${bar(it.progress, b.paused ? "is-paused" : "")}
      <div class="tc-run-line"><strong>${percent(it.progress)}</strong>
        <span>${b.paused ? t("paused") : `${speed(it.speed)}${it.fps ? ` · ${Math.round(it.fps)} fps` : ""}`}</span>
        <span>${t("{size} written", { size: bytes(it.outSize) })}</span>
        <span>${it.startedAt ? span(now - it.startedAt) : "—"}${left != null && !b.paused ? ` · ${t("{time} left", { time: span(left) })}` : ""}</span>
        <button type="button" class="tc-btn tc-btn-small" data-act="skip" data-arg="${it.sceneId}" data-batch="${b.id}" title="${t("Give up on this one and go on")}">${icons.skip} ${t("Skip")}</button></div>
    </article>`;
  })}</div></section>`;
}

function queued(s, b, items) {
  const q = items.filter((i) => i.state === "queued");
  if (!q.length || !isLive(b)) return html``;
  const shown = q.slice(0, Math.max(s.queueShown, QUEUE));
  return html`<section><h3 class="tc-h">${t("Up next")} <span class="tc-dim">${q.length.toLocaleString(locale())}</span></h3>
    <ul class="tc-list">${shown.map(
      (it) => html`<li data-key="${it.sceneId}"><a href="${sceneUrl(it.sceneId)}" class="tc-title">${it.title}</a>
        <span class="tc-dim">${bytes(it.size)}</span>
        ${b.state === "running" ? html`<button type="button" class="tc-btn tc-btn-small tc-btn-ghost" data-act="skip" data-arg="${it.sceneId}" data-batch="${b.id}" title="${t("Leave this one out")}">${icons.close}</button>` : ""}</li>`,
    )}</ul>
    ${shown.length < q.length ? html`<button type="button" class="tc-btn" data-act="more-queue">${t("Show more")}</button>` : ""}
  </section>`;
}

function results(s, b, items) {
  const failed = items.filter((i) => i.state === "failed");
  const done = items.filter((i) => i.state === "done").sort((a, c) => (c.finishedAt ?? 0) - (a.finishedAt ?? 0));
  const skipped = items.filter((i) => i.state === "skipped");
  if (!failed.length && !done.length && !skipped.length) return html``;
  const shown = done.slice(0, Math.max(s.resultsShown, RESULTS));
  const reasons = new Map();
  for (const i of skipped) reasons.set(i.note ?? t("not run"), (reasons.get(i.note ?? t("not run")) ?? 0) + 1);
  return html`${failed.length
    ? html`<section><h3 class="tc-h tc-err">${icons.warn} ${t("Failed")} <span class="tc-dim">${failed.length}</span></h3>
        <ul class="tc-list tc-fails">${failed.map(
          (it) => html`<li data-key="${it.sceneId}"><div><a href="${sceneUrl(it.sceneId)}" class="tc-title">${it.title}</a><div class="tc-err tc-errtext">${it.error}</div></div>
            <span class="tc-dim">${bytes(it.size)}</span></li>`,
        )}</ul></section>`
    : ""}
  ${done.length
    ? html`<section><h3 class="tc-h">${icons.check} ${t("Done")} <span class="tc-dim">${done.length.toLocaleString(locale())}</span></h3>
        <ul class="tc-list">${shown.map(
          (it) => html`<li data-key="${it.sceneId}"><a href="${sceneUrl(it.sceneId)}" class="tc-title">${it.title}</a>${modeBadge(it.mode)}
            <span class="tc-dim tc-sizes">${bytes(it.size)} → ${bytes(it.outSize)} <b>${change(it.size, it.outSize)}</b></span>
            <span class="tc-dim">${it.startedAt && it.finishedAt ? span(it.finishedAt - it.startedAt) : ""}</span></li>`,
        )}</ul>
        ${shown.length < done.length ? html`<button type="button" class="tc-btn" data-act="more-results">${t("Show more")}</button>` : ""}</section>`
    : ""}
  ${skipped.length
    ? html`<p class="tc-dim">${t("{n} skipped", { n: skipped.length })}: ${[...reasons].map(([r, n]) => `${n} ${r}`).join(", ")}.</p>`
    : ""}`;
}

function history(s, current) {
  if (s.batches.length < 2) return html``;
  const now = Date.now() / 1000 + s.clockSkew;
  return html`<section><h3 class="tc-h">${t("Runs")} <span class="tc-dim">${t("newest first")}</span></h3>
    <ul class="tc-list tc-history">${s.batches.map(
      (b) => html`<li data-key="${b.id}" class="${b.id === current.id ? "is-current" : ""}">
        <button type="button" class="tc-linkbtn" data-act="batch" data-arg="${b.id}">
          <span class="tc-badge tc-s-${b.paused ? "paused" : b.state}">${stateLabel(b)}</span>
          <span>${scenes(b.total)}</span>
          <span class="tc-dim">${ago(b.createdAt, now)}</span>
          <span class="tc-dim">${outcome(b)}</span>
          <span class="tc-dim">${b.bytesIn ? `${bytes(b.bytesIn)} → ${bytes(b.bytesOut)}` : ""}</span>
        </button></li>`,
    )}</ul></section>`;
}

// ---------- Storage ----------
const storageSorts = () => [
  ["size", t("Largest first")],
  ["made", t("Newest first")],
  ["change", t("Most shrunk first")],
  ["title", t("Title")],
];

function sortEntries(entries, sort) {
  const ratio = (e) => (e.row?.size ? e.file.size / e.row.size : 9);
  const title = (e) => (e.row?.title ?? `~ ${e.file.hash}`).toLowerCase();
  const by = {
    size: (a, b) => b.file.size - a.file.size,
    made: (a, b) => b.file.mtime - a.file.mtime,
    change: (a, b) => ratio(a) - ratio(b),
    title: (a, b) => (title(a) < title(b) ? -1 : title(a) > title(b) ? 1 : 0),
  };
  return [...entries].sort(by[sort]);
}

/** The transcodes in the order they are listed. */
const storageEntries = (s, d) =>
  sortEntries((s.transcodes?.files ?? []).map((file) => ({ file, row: d.byHash.get(file.hash.toLowerCase()) ?? null })), s.storageSort);

function storageView(s, d) {
  const tr = s.transcodes;
  if (!tr) return html`<div class="tc-empty"><p>${t("Reading the transcodes folder…")}</p></div>`;
  const total = tr.files.reduce((a, f) => a + f.size, 0);
  const orphanSize = d.orphans.reduce((a, f) => a + f.size, 0);
  const stale = tr.partial.filter((p) => !p.active);
  const staleSize = stale.reduce((a, f) => a + f.size, 0);
  const used = tr.disk.total && tr.disk.free != null ? 1 - tr.disk.free / tr.disk.total : 0;
  const entries = storageEntries(s, d);
  const shown = entries.slice(0, Math.max(s.storageShown, PAGE_SIZE));
  const picked = entries.filter((e) => s.storageSelected.has(e.file.hash));
  const pickedSize = picked.reduce((a, e) => a + e.file.size, 0);
  const allShown = shown.length > 0 && shown.every((e) => s.storageSelected.has(e.file.hash));
  return html`<section class="tc-cards">
      <div class="tc-card tc-card-static"><span class="tc-card-label">${icons.film} ${t("Transcodes")}</span><strong>${tr.files.length.toLocaleString(locale())}</strong><span class="tc-dim">${bytes(total)} · <code>${tr.dir}</code></span></div>
      <div class="tc-card tc-card-static"><span class="tc-card-label">${icons.disk} ${t("Free space")}</span><strong>${bytes(tr.disk.free)}</strong><span class="tc-dim">${tr.disk.total ? t("of {size}", { size: bytes(tr.disk.total) }) : ""}</span>${tr.disk.total ? bar(used, used > 0.9 ? "is-danger" : "") : ""}</div>
      <div class="tc-card tc-card-static"><span class="tc-card-label">${icons.warn} ${t("No scene")}</span><strong>${d.complete ? d.orphans.length : "—"}</strong><span class="tc-dim">${!d.complete ? s.libraryError || t("Reading your library…") : d.orphans.length ? t("{size} of transcodes whose scene is gone", { size: bytes(orphanSize) }) : t("Every transcode belongs to a scene")}</span>
        ${d.orphans.length ? html`<button type="button" class="tc-btn tc-btn-small" data-act="delete-orphans">${icons.trash} ${t("Delete them")}</button>` : ""}</div>
      <div class="tc-card tc-card-static"><span class="tc-card-label">${icons.broom} ${t("Unfinished")}</span><strong>${stale.length}</strong><span class="tc-dim">${stale.length ? t("{size} left by runs that were stopped", { size: bytes(staleSize) }) : t("No leftovers")}</span>
        ${stale.length ? html`<button type="button" class="tc-btn tc-btn-small" data-act="clean-partials">${icons.broom} ${t("Clean up")}</button>` : ""}</div>
    </section>
    ${!tr.files.length
      ? html`<div class="tc-empty"><p>${t("No transcodes yet.")}</p><p class="tc-dim">${t("Stash plays the original files until you make some on the Library tab.")}</p></div>`
      : html`<div class="tc-toolbar">
          <span class="tc-dim">${transcodesN(tr.files.length)}</span>
          ${select("storage-sort", s.storageSort, storageSorts())}
          <span class="tc-spacer"></span>
          <button type="button" class="tc-btn tc-btn-danger"${flag(!picked.length, "disabled")} data-act="delete-selected">${icons.trash} ${picked.length ? t("Delete {n} ({size})", { n: picked.length, size: bytes(pickedSize) }) : t("Delete")}</button>
        </div>
        <div class="tc-tablewrap"><table class="tc-table">
          <thead><tr><th class="tc-c-check"><input type="checkbox" data-act="storage-select-shown"${flag(allShown, "checked")} /></th><th>${t("Scene")}</th><th class="tc-num">${t("Original")}</th><th class="tc-num">${t("Transcode")}</th><th class="tc-num">${t("Change")}</th><th>${t("Made")}</th></tr></thead>
          <tbody>${shown.map(
            ({ file, row }) => html`<tr data-key="${file.hash}" class="${s.storageSelected.has(file.hash) ? "is-sel" : ""}">
              <td class="tc-c-check"><input type="checkbox" data-act="storage-select" data-arg="${file.hash}"${flag(s.storageSelected.has(file.hash), "checked")} /></td>
              <td class="tc-c-title">${row ? html`<a class="tc-title" href="${sceneUrl(row.id)}" title="${row.path}">${row.title}</a><div class="tc-dim tc-path">${row.path.split(/[\\/]/).pop()}</div>` : html`<span class="tc-dim">${d.complete ? t("No scene") : "…"}</span><div class="tc-dim tc-path">${file.hash}.mp4</div>`}</td>
              <td class="tc-num">${row ? bytes(row.size) : "—"}</td>
              <td class="tc-num">${bytes(file.size)}</td>
              <td class="tc-num">${row ? change(row.size, file.size) : ""}</td>
              <td class="tc-dim">${ago(file.mtime)}</td></tr>`,
          )}</tbody></table></div>
        ${shown.length < entries.length ? html`<div class="tc-tablefoot"><span class="tc-dim">${t("Showing {n} of {total}", { n: num(shown.length), total: num(entries.length) })}</span><button type="button" class="tc-btn" data-act="more-storage">${t("Show more")}</button></div>` : ""}`}`;
}

// ---------- Starting a run ----------
function dialogView(s) {
  const d = s.dialog;
  if (!d) return html``;
  return html`<div class="tc-modal" data-act="backdrop"><div class="tc-dialog" role="dialog" aria-modal="true">${startDialog(s, d)}</div></div>`;
}

function startDialog(s, d) {
  const o = s.options;
  const info = s.info;
  const picked = d.ids.map((id) => s.rows.find((r) => r.id === id)).filter((r) => !!r);
  const existing = picked.filter((r) => r.transcode).length;
  const todo = picked.filter((r) => !r.transcode || o.overwrite);
  const est = estimate(todo, o, s.speeds);
  const disk = s.transcodes?.disk.free ?? info.disk.free;
  const lowDisk = disk != null && est.outBytes > disk - info.minFreeBytes;

  return html`<h3>${todo.length === 1 ? t("Transcode 1 scene") : t("Transcode {n} scenes", { n: todo.length })}</h3>
    ${existing ? html`<p class="tc-dim">${o.overwrite ? t("Already transcoded, will be made again: {n}", { n: existing }) : t("Already transcoded, will be left alone: {n}", { n: existing })}</p>` : ""}

    <div class="tc-plan">
      ${MODES.map((m) => {
        const b = est.byMode[m];
        return html`<div class="tc-plan-tile tc-m-${m}${b.count ? "" : " is-empty"}"><strong>${b.count}</strong><span>${t(MODE_LABEL[m])}</span><small>${b.count ? span(b.media / Math.max(0.1, s.speeds[m])) : "—"}</small></div>`;
      })}
      <div class="tc-plan-total"><span>${t("About")} <strong>${span(est.seconds)}</strong></span><span>${t("writes about")} <strong>${bytes(est.outBytes)}</strong></span></div>
    </div>
    ${lowDisk ? html`<p class="tc-warn">${icons.warn} ${t("That may not fit: {free} free, {keep} are kept free. The run stops when the disk is nearly full.", { free: bytes(disk), keep: bytes(info.minFreeBytes, 0) })}</p>` : ""}
    <p class="tc-dim tc-note">${s.speedsLearned.length ? t("Time estimated from your earlier runs.") : t("Time is a rough guess until you have run something here.")}</p>

    ${optionsFields(o, info, d.advanced, { batch: true })}

    <div class="tc-dialog-foot">
      <button type="button" class="tc-btn" data-act="dialog-close">${t("Cancel")}</button>
      <button type="button" class="tc-btn tc-btn-primary" data-act="dialog-ok"${flag(!todo.length || d.busy, "disabled")}>${icons.play} ${t("Start")}${todo.length ? ` (${todo.length})` : ""}</button>
    </div>`;
}

// ---------- The page ----------
function pageView(s) {
  const d = derive(s);
  const live = s.batches.filter(isLive);
  const tab = (id, label, badge = "") =>
    html`<button type="button" role="tab" class="tc-tab${s.tab === id ? " is-on" : ""}" aria-selected="${String(s.tab === id)}" data-act="tab" data-arg="${id}">${label}${badge}</button>`;
  const disk = s.transcodes?.disk ?? s.info?.disk;
  return html`<div class="tc">
    <header class="kb-head"><div class="kb-head-title">
      <h1 class="kb-h1">${t("Transcodes")}</h1>
      <p class="kb-sub">${t("Make the videos your browser can't play, playable. Stash plays a transcode instead of the original as soon as it exists.")}</p>
    </div>
      <div class="tc-head-side">
        ${s.info?.ffmpeg ? html`<span class="tc-chip" title="${s.info.ffmpeg.path}">ffmpeg ${s.info.ffmpeg.version.split(" ")[0]}</span>` : ""}
        ${disk?.free != null ? html`<span class="tc-chip" title="${t("Free space where the transcodes go")}">${icons.disk} ${t("{size} free", { size: bytes(disk.free) })}</span>` : ""}
        <button type="button" class="tc-btn tc-btn-icon" data-act="refresh" title="${t("Read everything again")}">${icons.refresh}</button>
      </div>
    </header>
    ${notices(s)}
    <nav class="tc-tabs" role="tablist">
      ${tab("library", t("Library"), s.rows.length && d.summary.needs.count ? html`<span class="tc-count">${d.summary.needs.count.toLocaleString(locale())}</span>` : "")}
      ${tab("activity", t("Activity"), live.length ? html`<span class="tc-count tc-count-live">${live.length === 1 ? t("running") : live.length}</span>` : "")}
      ${tab("storage", t("Storage"), s.transcodes ? html`<span class="tc-count">${s.transcodes.files.length.toLocaleString(locale())}</span>` : "")}
    </nav>
    <div class="tc-main" role="tabpanel">
      ${s.infoError ? "" : s.tab === "library" ? libraryView(s, d) : s.tab === "activity" ? activityView(s) : storageView(s, d)}
    </div>
    ${selectionBar(s)}
    ${dialogView(s)}
  </div>`;
}

function notices(s) {
  if (s.infoError) {
    return html`<div class="tc-notice tc-notice-error">${icons.warn}<div><strong>${t("Stash UI's backend can't be reached.")}</strong><div>${s.infoError}</div>
      <div class="tc-dim">${t("It needs Python on the computer Stash runs on.")}</div></div>
      <button type="button" class="tc-btn" data-act="refresh">${t("Try again")}</button></div>`;
  }
  const info = s.info;
  if (info?.problem) {
    return html`<div class="tc-notice tc-notice-error">${icons.warn}<div><strong>${t("Can't make transcodes yet.")}</strong><div>${info.problem}</div></div></div>`;
  }
  return html``;
}

const FAST_POLL = 1500;
const SLOW_POLL = 8000;
const HIDDEN_POLL = 20000;

export async function render(main) {
  const root = document.createElement("div");
  main.replaceChildren(root);
  const s = {
    tab: ["activity", "storage"].includes(store.get("tcTab")) ? store.get("tcTab") : "library",
    info: null,
    infoError: null,
    scenes: null,
    loading: null,
    libraryError: null,
    transcodes: null,
    rows: [],
    hevcOk: deviceHevcOk(),
    filter: loadFilter(),
    selected: new Set(),
    lastClicked: null,
    shown: PAGE_SIZE,
    batches: [],
    clockSkew: 0,
    batchId: null,
    items: new Map(),
    queue: [],
    options: null,
    speeds: defaultSpeeds(4),
    speedsLearned: [],
    dialog: null,
    storageSelected: new Set(),
    storageSort: "size",
    storageShown: PAGE_SIZE,
    stopping: new Set(),
    resultsShown: 10,
    queueShown: 8,
  };
  root.classList.add("tc-root");
  let disposed = false;
  let pending = false;
  let pollTimer = null;
  let searchTimer = null;

  const paint = () => {
    if (pending || disposed) return;
    pending = true;
    queueMicrotask(() => {
      pending = false;
      if (!disposed) morph(root, pageView(s));
    });
  };

  const rebuildRows = () => {
    if (!s.scenes || !s.info) return;
    s.rows = buildRows(s.scenes, s.info.namingAlgorithm, s.hevcOk, s.transcodes?.files ?? []);
    // selection and paging survive, minus scenes that are gone
    const ids = new Set(s.rows.map((r) => r.id));
    s.selected = new Set([...s.selected].filter((id) => ids.has(id)));
  };

  // --- loading

  async function loadTranscodes() {
    try {
      s.transcodes = await backend.transcodes();
      s.storageSelected = new Set([...s.storageSelected].filter((h) => s.transcodes.files.some((f) => f.hash === h)));
      rebuildRows();
    } catch (e) {
      errorToast(e, t("Reading the transcodes folder"));
    }
    paint();
  }

  async function loadScenes() {
    s.loading = { loaded: 0, total: 0 };
    s.libraryError = null;
    paint();
    try {
      s.scenes = await loadLibrary((loaded, total) => {
        s.loading = { loaded, total };
        paint();
      });
      rebuildRows();
    } catch (e) {
      s.libraryError = e.message;
    }
    s.loading = null;
    paint();
  }

  async function loadAll() {
    s.infoError = null;
    try {
      s.info = await backend.info();
    } catch (e) {
      s.infoError = e.message;
      paint();
      return;
    }
    s.options = loadOptions(s.info.defaults, s.info.encoders.map((x) => x.id), s.hevcOk);
    s.speeds = defaultSpeeds(s.info.cpus);
    paint();
    // the library is the slow one; the rest shows up meanwhile
    const library = loadScenes();
    await Promise.all([loadTranscodes(), refreshStatus()]);
    await library;
    rebuildRows();
    paint();
  }

  /** Batch records (and the items of live ones); toasts a batch that just ended. */
  async function refreshStatus() {
    let status;
    try {
      status = await backend.status();
    } catch {
      return; // stash restarting or a hiccup: the next poll tries again
    }
    const before = new Map(s.batches.map((b) => [b.id, b.state]));
    s.batches = status.batches;
    s.clockSkew = status.now - Date.now() / 1000;
    const { speeds, learned } = learnSpeeds(s.batches, defaultSpeeds(s.info?.cpus ?? 4));
    s.speeds = speeds;
    s.speedsLearned = learned;
    const ended = [];
    for (const b of s.batches) {
      if (isLive(b)) continue;
      s.stopping.delete(b.id);
      const was = before.get(b.id);
      if (was === "running" || was === "queued") ended.push(b);
    }
    // items: live batches, the one on show, and any batch that changed
    const want = new Set(s.batches.filter(isLive).map((b) => b.id));
    if (s.tab === "activity") {
      const shown = pickBatch(s.batches, s.batchId);
      if (shown) want.add(shown.id);
    }
    for (const b of ended) want.add(b.id);
    await Promise.all(
      [...want].map(async (id) => {
        const b = s.batches.find((x) => x.id === id);
        if (!b) return;
        if (s.items.get(id)?.rev === b.rev) return;
        try {
          const res = await backend.items(id);
          if (res.items) s.items.set(id, res);
        } catch {
          // keep what we have
        }
      }),
    );
    if (s.batches.some(isLive)) {
      jobs.queue().then(
        (q) => {
          s.queue = q;
          paint();
        },
        () => undefined,
      );
    }
    for (const b of ended) {
      const text = `${outcome(b)}${b.bytesIn ? ` (${bytes(b.bytesIn)} → ${bytes(b.bytesOut)})` : ""}`;
      if (b.state === "done") toast(b.counts.failed ? t("Finished with problems: {what}", { what: text }) : t("Finished: {what}", { what: text }), b.counts.failed ? "error" : "ok");
      else toast(`${stateLabel(b)}: ${text}`, "error");
    }
    if (ended.length) await loadTranscodes();
    paint();
  }

  function schedulePoll() {
    if (disposed) return;
    const live = s.batches.some(isLive);
    const wait = document.hidden ? HIDDEN_POLL : live ? FAST_POLL : SLOW_POLL;
    pollTimer = setTimeout(async () => {
      await refreshStatus();
      schedulePoll();
    }, wait);
  }

  // --- actions

  const setFilter = (patch) => {
    s.filter = { ...s.filter, ...patch };
    s.shown = PAGE_SIZE;
    saveFilter(s.filter);
    paint();
  };

  const rowsByIds = (ids) => ids.map((id) => s.rows.find((r) => r.id === id)).filter((r) => !!r);

  function openStart(ids) {
    const rows = rowsByIds(ids).filter((r) => r.hash && r.category !== "unknown");
    if (!rows.length) return toast(t("There is nothing to transcode there."), "error");
    if (!s.options) return;
    s.dialog = { ids: rows.map((r) => r.id), advanced: false };
    paint();
  }

  async function runStart() {
    const d = s.dialog;
    if (!d || d.busy || !s.options) return;
    const o = s.options;
    const ids = rowsByIds(d.ids).filter((r) => !r.transcode || o.overwrite).map((r) => r.id);
    if (!ids.length) return;
    d.busy = true; // (a second click must not start it twice)
    paint();
    try {
      const batchId = newBatchId();
      saveOptions(o);
      await startBatch(batchId, ids, o);
      s.dialog = null;
      s.selected = new Set();
      s.batchId = batchId;
      s.tab = "activity";
      store.set("tcTab", "activity");
      toast(t("Started. It runs as a job in Stash (Tasks)."), "ok");
      await refreshStatus();
      paint();
    } catch (e) {
      d.busy = false;
      errorToast(e, t("Transcode"));
      paint();
    }
  }

  /** Asks first; a failing `run` is told. */
  async function confirm(title, text, ok, run) {
    if (!(await confirmDialog({ title, text, ok, danger: true })).ok) return;
    try {
      await run();
    } catch (e) {
      errorToast(e, title);
    }
    paint();
  }

  const deleteHashes = (hashes, more) => {
    const size = (s.transcodes?.files ?? []).filter((f) => hashes.includes(f.hash)).reduce((a, f) => a + f.size, 0);
    return confirm(
      hashes.length === 1 ? t("Delete 1 transcode?") : t("Delete {n} transcodes?", { n: hashes.length }),
      t("{size} will be freed. Stash plays the original files again, and transcodes can be made again any time.", { size: bytes(size) }),
      t("Delete"),
      async () => {
        const res = await backend.remove(hashes, more);
        s.storageSelected = new Set();
        toast(t("Deleted {n}, freed {size}", { n: res.deleted, size: bytes(res.freed) }), "ok");
        await loadTranscodes();
      },
    );
  };

  const batchOf = (id) => s.batches.find((b) => b.id === id);

  async function act(name, arg, el, ev) {
    switch (name) {
      case "tab":
        s.tab = arg;
        store.set("tcTab", s.tab);
        if (s.tab === "activity") void refreshStatus();
        if (s.tab === "storage") void loadTranscodes();
        return paint();
      case "refresh":
        void loadAll();
        return;
      case "status":
        return setFilter({ status: arg, reason: "all" });
      case "reason":
        s.tab = "library";
        return setFilter({ status: "needs", reason: s.filter.reason === arg && s.filter.status === "needs" ? "all" : arg });
      case "dir":
        return setFilter({ dir: s.filter.dir === "asc" ? "desc" : "asc" });
      case "more":
        s.shown += PAGE_SIZE;
        return paint();
      case "select": {
        const rows = derive(s).filtered;
        const input = el;
        if (ev?.shiftKey && s.lastClicked) {
          const a = rows.findIndex((r) => r.id === s.lastClicked);
          const b = rows.findIndex((r) => r.id === arg);
          if (a >= 0 && b >= 0) for (const r of rows.slice(Math.min(a, b), Math.max(a, b) + 1)) input.checked ? s.selected.add(r.id) : s.selected.delete(r.id);
        } else if (input.checked) s.selected.add(arg);
        else s.selected.delete(arg);
        s.lastClicked = arg;
        return paint();
      }
      case "select-shown": {
        const rows = derive(s).filtered.slice(0, Math.max(s.shown, PAGE_SIZE));
        const on = el.checked;
        for (const r of rows) on ? s.selected.add(r.id) : s.selected.delete(r.id);
        return paint();
      }
      case "select-matching":
        for (const r of derive(s).filtered) s.selected.add(r.id);
        return paint();
      case "clear":
        s.selected = new Set();
        return paint();
      case "start-selected":
        return openStart([...s.selected]);
      case "start-row":
        return openStart([arg]);
      case "start-reason":
        return openStart(s.rows.filter((r) => r.category === arg && !r.transcode).map((r) => r.id));
      case "quality": {
        const next = s.options && applyQuality(s.options, arg);
        if (next) s.options = next;
        else if (s.dialog) s.dialog.advanced = true;
        return paint();
      }
      case "dialog-close":
        s.dialog = null;
        return paint();
      case "backdrop":
        if (ev && ev.target === el) {
          s.dialog = null;
          paint();
        }
        return;
      case "dialog-ok":
        return void runStart();
      case "batch":
        s.batchId = arg;
        void refreshStatus();
        return paint();
      case "more-results":
        s.resultsShown += 25;
        return paint();
      case "more-queue":
        s.queueShown += 25;
        return paint();
      case "pause":
      case "resume":
        try {
          await backend.control(arg, name);
          const b = batchOf(arg);
          if (b) b.paused = name === "pause";
          paint();
        } catch (e) {
          errorToast(e, name === "pause" ? t("Pause") : t("Resume"));
        }
        return;
      case "skip":
        try {
          await backend.control(el.dataset.batch ?? "", "skip", [arg]);
          const items = s.items.get(el.dataset.batch ?? "");
          const it = items?.items.find((i) => i.sceneId === arg);
          if (it && it.state === "queued") it.state = "skipped";
          paint();
        } catch (e) {
          errorToast(e, t("Skipping"));
        }
        return;
      case "stop": {
        const b = batchOf(arg);
        if (!b) return;
        confirm(
          t("Stop this run?"),
          t("The file in progress is discarded. Transcodes that are finished stay, and you can start the rest again later."),
          t("Stop"),
          async () => {
            const job = findJob(await jobs.queue(), b);
            if (!job) throw new Error(t("Its job wasn't found – stop it in Tasks"));
            await jobs.stop(job.id);
            s.stopping.add(b.id);
          },
        );
        return;
      }
      case "retry": {
        const b = batchOf(arg);
        const items = s.items.get(arg)?.items ?? [];
        const ids = items.filter((i) => i.state === "failed").map((i) => i.sceneId);
        if (!b || !ids.length) return;
        try {
          const options = { ...s.options, ...b.options };
          const batchId = newBatchId();
          await startBatch(batchId, ids, options);
          s.batchId = batchId;
          toast(t("Started. It runs as a job in Stash (Tasks)."), "ok");
          await refreshStatus();
        } catch (e) {
          errorToast(e, t("Retrying"));
        }
        return;
      }
      case "storage-select": {
        const on = el.checked;
        on ? s.storageSelected.add(arg) : s.storageSelected.delete(arg);
        return paint();
      }
      case "storage-select-shown": {
        const files = storageEntries(s, derive(s)).slice(0, Math.max(s.storageShown, PAGE_SIZE)).map((e) => e.file);
        const on = el.checked;
        for (const f of files) on ? s.storageSelected.add(f.hash) : s.storageSelected.delete(f.hash);
        return paint();
      }
      case "more-storage":
        s.storageShown += PAGE_SIZE;
        return paint();
      case "delete-selected":
        return deleteHashes([...s.storageSelected]);
      case "delete-orphans":
        return deleteHashes(derive(s).orphans.map((f) => f.hash), { orphans: true });
      case "clean-partials":
        return confirm(t("Clean up unfinished files?"), t("These are half-written files from runs that were stopped. They're of no use."), t("Clean up"), async () => {
          const res = await backend.remove([], { partials: true });
          toast(t("Deleted {n}, freed {size}", { n: res.deleted, size: bytes(res.freed) }), "ok");
          await loadTranscodes();
        });
    }
  }

  function change(name, el) {
    if (name.startsWith("opt:") && s.options) {
      s.options = applyOptionChange(s.options, name.slice(4), el);
      return paint();
    }
    switch (name) {
      case "codec":
        return setFilter({ codec: el.value });
      case "container":
        return setFilter({ container: el.value });
      case "sort":
        return setFilter({ sort: el.value });
      case "storage-sort":
        s.storageSort = el.value;
        return paint();
      case "hevc":
        s.hevcOk = el.checked;
        saveHevc(s.hevcOk);
        if (s.options) s.options = { ...s.options, keepHevc: s.hevcOk };
        rebuildRows();
        return paint();
    }
  }

  // --- events (delegated: the markup is replaced all the time)

  const onClick = (e) => {
    const el = e.target.closest("[data-act]");
    if (!el || !root.contains(el)) return;
    // checkboxes act on `change`-like state, which is already updated on click
    void act(el.dataset.act, el.dataset.arg ?? "", el, e);
  };
  const onChange = (e) => {
    const el = e.target.closest("[data-change]");
    if (el && root.contains(el)) change(el.dataset.change, el);
  };
  const onInput = (e) => {
    const el = e.target.closest("[data-input='q']");
    if (!el) return;
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => setFilter({ q: el.value }), 150);
  };
  const onToggle = (e) => {
    const el = e.target;
    if (el.classList?.contains("tc-adv") && s.dialog) s.dialog.advanced = el.open;
  };
  const onKey = (e) => {
    if (e.key === "Escape" && s.dialog) {
      s.dialog = null;
      paint();
    }
  };
  root.addEventListener("click", onClick);
  root.addEventListener("change", onChange);
  root.addEventListener("input", onInput);
  root.addEventListener("toggle", onToggle, true);
  document.addEventListener("keydown", onKey);

  paint();
  void loadAll().then(schedulePoll);

  return () => {
    disposed = true;
    if (pollTimer) clearTimeout(pollTimer);
    if (searchTimer) clearTimeout(searchTimer);
    root.removeEventListener("click", onClick);
    root.removeEventListener("change", onChange);
    root.removeEventListener("input", onInput);
    root.removeEventListener("toggle", onToggle, true);
    document.removeEventListener("keydown", onKey);
  };
}
