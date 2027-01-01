// The "Transcode" section of the player's info bar: does a browser play this file, its transcode, making / removing one,
// and whether jumping around in the file will stall.

import { toast, errorToast, confirmDialog } from "../ui.js";
import { t } from "../i18n.js";
import { html, morph } from "../morph.js";
import {
  ago, backend, buildRows, bytes, CATEGORIES, change, defaultSpeeds, deviceHevcOk, estimate, followScene, isBusy,
  itemEta, jobs, learnSpeeds, loadInfo, loadOptions, newBatchId, percent, planMode, resolution, saveOptions, span,
  speed, startBatch,
} from "../transcodes.js";
import {
  applyOptionChange, applyQuality, bar, categoryBadge, flag, icons, modeBadge, optionsFields,
} from "./transcodeparts.js";

export function mountTranscodePanel(el, sceneId) {
  let info = null;
  let infoError = null;
  let options = null;
  let speeds = null;
  let follow = { status: null, namingAlgorithm: "OSHASH", job: null, loading: true, error: null };
  let open = false;
  let advanced = false;
  let busy = false;
  let seek = null;
  let seekState = "idle";
  let seekError = null;
  let wasBusy = false;
  /** the transcode appeared while this panel was open: the player needs a reload to use it */
  let fresh = false;
  let disposed = false;
  const hevcOk = deviceHevcOk();
  el.classList.add("tc-root", "tc-x");

  const follower = followScene(sceneId, (st) => {
    const nowBusy = isBusy(st.status);
    if (wasBusy && !nowBusy && st.status?.transcode) fresh = true;
    wasBusy = nowBusy;
    follow = st;
    paint();
  });

  const fetchInfo = (retry = false) => {
    infoError = null;
    loadInfo(retry).then(
      (i) => {
        if (disposed) return;
        info = i;
        options = options ?? loadOptions(i.defaults, i.encoders.map((e) => e.id), hevcOk);
        paint();
      },
      (e) => {
        if (disposed) return;
        infoError = e.message;
        paint();
      },
    );
    if (!speeds) {
      backend.status().then(
        (res) => {
          if (disposed) return;
          speeds = learnSpeeds(res.batches, defaultSpeeds(info?.cpus ?? 4)).speeds;
          paint();
        },
        () => undefined,
      );
    }
  };

  const paint = () => {
    if (!disposed) morph(el, view());
  };

  /** The scene as a library row: what it needs, its transcode. */
  function rowOf(st) {
    if (!st.scene?.files?.length) return null;
    const row = buildRows([st.scene], follow.namingAlgorithm, hevcOk, st.transcode ? [st.transcode] : [])[0];
    return { ...row, hash: st.hash, transcode: st.transcode };
  }

  function view() {
    const st = follow.status;
    if (!st) return follow.loading ? html`<p class="tc-dim">${t("Checking…")}</p>` : html`<p class="tc-err">${follow.error}</p>`;
    if (!st.scene) return html`<p class="tc-dim">${t("Stash doesn't know this scene.")}</p>`;
    const row = rowOf(st);
    if (!row) return html`<p class="tc-dim">${t("This scene has no file to transcode.")}</p>`;
    const rec = st.record;
    const live = st.live;
    const parts = [facts(row)];
    const pageLink = html`<a class="tc-dim tc-x-pagelink" href="#/transcodes">${t("All transcodes")}</a>`;
    const openButton = (label, primary) =>
      html`<p><button type="button" class="tc-btn tc-btn-small${primary ? " tc-btn-primary" : ""}" data-act="open">${primary ? icons.transcode : icons.refresh} ${label}</button> ${pageLink}</p>`;

    if (live) {
      const eta = itemEta(live);
      parts.push(html`<div class="tc-x-run">
        <div class="tc-x-row"><span>${modeBadge(live.mode)} ${live.paused ? t("Paused") : t("Transcoding…")}</span>${controls(rec?.batchTotal ?? 1)}</div>
        ${bar(live.progress, live.paused ? "is-paused" : "")}
        <small class="tc-dim">${percent(live.progress)}${live.speed ? ` · ${speed(live.speed)}` : ""}${live.fps ? ` · ${Math.round(live.fps)} fps` : ""}${eta != null && !live.paused ? ` · ${t("{time} left", { time: span(eta) })}` : ""}${live.outSize ? ` · ${t("{size} written", { size: bytes(live.outSize) })}` : ""}</small>
      </div>`);
    } else if (rec?.state === "queued") {
      parts.push(html`<div class="tc-x-row"><span>${rec.batchState === "queued" ? t("Waiting in Stash's job queue…") : t("Waiting for its turn in the run…")}</span>${controls(rec.batchTotal)}</div>`);
    } else if (rec?.state === "running") {
      parts.push(html`<div class="tc-x-run"><div class="tc-x-row"><span>${t("Transcoding…")}</span>${controls(rec.batchTotal)}</div>${bar(rec.progress, "is-busy")}</div>`);
    } else if (st.transcode) {
      parts.push(html`<div class="tc-x-row">
        <span>${icons.check} ${t("Has a transcode:")} <b>${bytes(st.transcode.size)}</b>${row.size ? ` (${change(row.size, st.transcode.size)})` : ""} · ${ago(st.transcode.mtime)}</span>
        <span>
          ${fresh ? html`<button type="button" class="tc-btn tc-btn-small tc-btn-primary" data-act="reload" title="${t("The player picks the transcode up when the page loads")}">${icons.refresh} ${t("Reload to play it")}</button>` : ""}
          <button type="button" class="tc-btn tc-btn-small tc-btn-danger" data-act="remove"${flag(busy, "disabled")} title="${t("Deletes the transcode; Stash then streams the original again")}">${icons.trash} ${t("Remove")}</button>
        </span>
      </div>`);
      if (!open) parts.push(openButton(t("Make it again…"), false));
    } else if (rec?.state === "failed") {
      parts.push(html`<p class="tc-err">${icons.warn} ${t("Failed")}: ${rec.error ?? "?"}</p>`);
      if (!open && canRun(row)) parts.push(openButton(t("Try again…"), true));
    } else if (rec?.state === "skipped" && rec.note !== "already transcoded") {
      parts.push(html`<p class="tc-dim">${t("The last run skipped it: {why}", { why: rec.note ?? t("not run") })}</p>`);
      if (!open && canRun(row)) parts.push(openButton(t("Transcode…"), true));
    } else if (!row.hash) {
      parts.push(html`<p class="tc-dim">${icons.warn} ${t("Stash has no {kind} checksum of this file yet, so a transcode can't be named. Scan it first.", { kind: follow.namingAlgorithm === "MD5" ? "MD5" : "oshash" })}</p>`);
    } else if (row.category === "unknown") {
      parts.push(html`<p class="tc-dim">${icons.warn} ${t("Stash hasn't read this file's codecs yet (scan it). Whether it needs a transcode is unknown.")}</p>`);
    } else if (row.category === "ok") {
      parts.push(html`<p class="tc-dim">${icons.check} ${hevcOk && row.vcodec === "hevc" ? t("Plays as it is on devices that play HEVC.") : t("Plays in a browser as it is. A transcode isn't needed.")}</p>`);
      parts.push(seekBlock());
      if (!open) parts.push(openButton(seek?.issues.length ? t("Fix it…") : t("Transcode anyway…"), !!seek?.issues.length));
    } else {
      parts.push(html`<p>${icons.warn} ${t("Needs a transcode.")} <span class="tc-dim">${t(CATEGORIES[row.category].hint)}</span></p>`);
      if (!open) parts.push(openButton(t("Transcode…"), true));
    }
    if (st.partial && !st.partial.active && !isBusy(st)) {
      parts.push(html`<p class="tc-dim tc-x-note">${icons.warn} ${t("An unfinished transcode ({size}) is left over from an interrupted run. Transcodes → Storage removes it.", { size: bytes(st.partial.size) })}</p>`);
    }
    if (open && !isBusy(st)) parts.push(form(row));
    return html`${parts}`;
  }

  /** Seeking stalls when the MP4's index is at the end or the keyframes are far apart; checked on click (it reads the file). */
  function seekBlock() {
    if (seekState === "checking") return html`<p class="tc-dim tc-x-note">${t("Reading the file's index and keyframes…")}</p>`;
    if (seekError) return html`<p class="tc-err">${icons.warn} ${seekError} <button type="button" class="tc-btn tc-btn-small" data-act="seek">${t("Try again")}</button></p>`;
    if (!seek) {
      return html`<p class="tc-x-note"><button type="button" class="tc-btn tc-btn-small" data-act="seek" title="${t("Seeking stalls when the MP4's index is at the end of the file or its keyframes are far apart")}">${icons.refresh} ${t("Check seeking")}</button></p>`;
    }
    if (!seek.issues.length) {
      return html`<p class="tc-dim tc-x-note">${icons.check} ${t("Seeking should be quick.")}</p>`;
    }
    const why = [
      seek.issues.includes("index") ? t("Seeking stalls: the index is at the end of the file, so the player has to fetch the tail first.") : "",
      seek.issues.includes("keyframes") ? t("Seeking stalls: the keyframes are up to {time} apart, so every jump decodes from far back.", { time: span(seek.maxGap ?? 0) }) : "",
    ].filter(Boolean);
    const fix = seek.issues.includes("keyframes") ? t("The video is re-encoded with a keyframe every 2 s.") : t("A remux moves the index to the front: seconds, no quality loss.");
    return html`<p class="tc-warn tc-x-note">${icons.warn} ${why.join(" ")} ${fix}</p>`;
  }

  async function checkSeek() {
    if (seekState === "checking") return;
    seekState = "checking";
    seekError = null;
    paint();
    try {
      seek = await backend.seekCheck(sceneId);
    } catch (e) {
      seekError = e.message;
    }
    seekState = "idle";
    paint();
  }

  const canRun = (row) => !!row.hash && row.category !== "unknown";

  function facts(row) {
    const bits = [[row.vcodec, row.acodec].filter(Boolean).join(" / "), row.container, resolution(row.width, row.height), row.size ? bytes(row.size) : ""].filter(Boolean);
    return html`<p class="tc-x-facts">${categoryBadge(row.category)} <span class="tc-dim" title="${row.path}">${bits.join(" · ")}</span></p>`;
  }

  function controls(batchTotal) {
    const many = batchTotal > 1;
    return html`<span>
      ${many ? html`<button type="button" class="tc-btn tc-btn-small" data-act="skip"${flag(busy, "disabled")} title="${t("Leaves this scene out; the run goes on with the others")}">${icons.skip} ${t("Skip")}</button>` : ""}
      ${follow.job ? html`<button type="button" class="tc-btn tc-btn-small tc-btn-danger" data-act="stop"${flag(busy || follow.job.status === "STOPPING", "disabled")} title="${many ? t("Stops the whole run this scene is part of") : t("Stops the job")}">${icons.stop} ${many ? t("Stop the run") : t("Stop")}</button>` : ""}
    </span>`;
  }

  function form(row) {
    const o = options;
    const again = !!row.transcode;
    let plan = html``;
    if (o && info) {
      const far = !!seek?.issues.includes("keyframes");
      const mode = planMode(row, o, far);
      const est = estimate([row], o, speeds ?? defaultSpeeds(info.cpus), far);
      const disk = info.disk.free;
      const lowDisk = disk != null && est.outBytes > disk - info.minFreeBytes;
      plan = html`<p class="tc-x-note">${modeBadge(mode)} ${t("About {time}, writes about {size}", { time: span(est.seconds), size: bytes(est.outBytes) })}${speeds ? "" : html` <span class="tc-dim">${t("(a rough guess)")}</span>`}</p>
        ${lowDisk ? html`<p class="tc-warn">${icons.warn} ${t("That may not fit: {free} free, {keep} are kept free.", { free: bytes(disk), keep: bytes(info.minFreeBytes, 0) })}</p>` : ""}`;
    }
    return html`<div class="tc-x-form">
      ${infoError ? html`<div class="tc-err">${t("ffmpeg can't be checked:")} ${infoError} <button type="button" class="tc-btn tc-btn-small" data-act="recheck">${t("Try again")}</button></div>` : ""}
      ${info?.problem ? html`<div class="tc-err">${icons.warn} ${info.problem} <a class="tc-dim" href="#/transcodes">${t("Open the Transcodes page")}</a></div>` : ""}
      ${plan}
      ${o && info ? optionsFields(o, info, advanced, { batch: false }) : infoError ? "" : html`<p class="tc-dim">${t("Checking ffmpeg…")}</p>`}
      ${again ? html`<p class="tc-dim tc-x-note">${t("The transcode that exists is replaced when this one is done.")}</p>` : ""}
      <div class="tc-x-row tc-x-foot">
        <button type="button" class="tc-btn tc-btn-primary" data-act="start"${flag(!o || !info || !!info.problem || busy, "disabled")}>${icons.play} ${again ? t("Make it again") : t("Transcode")}</button>
        <button type="button" class="tc-btn" data-act="cancel">${t("Cancel")}</button>
      </div>
    </div>`;
  }

  async function start() {
    const st = follow.status;
    if (!options || !info || busy || !st) return;
    busy = true;
    paint();
    try {
      const batchId = newBatchId();
      saveOptions(options);
      const jobId = await startBatch(batchId, [sceneId], { ...options, overwrite: !!st.transcode, parallel: 1, onError: "continue" });
      open = false;
      fresh = false;
      seek = null;
      follower.track(batchId, jobId);
      toast(t("Started. It runs as a job in Stash (Tasks)."), "ok");
    } catch (e) {
      errorToast(e, t("Transcode"));
    }
    busy = false;
    paint();
  }

  async function stopJob() {
    if (!follow.job || busy) return;
    busy = true;
    paint();
    try {
      await jobs.stop(follow.job.id);
      toast(t("Stopping…"));
      setTimeout(() => follower.refresh(), 1500);
    } catch (e) {
      errorToast(e, t("Stop"));
    }
    busy = false;
    paint();
  }

  async function skip() {
    const batchId = follow.status?.live?.batchId ?? follow.status?.record?.batchId;
    if (!batchId || busy) return;
    busy = true;
    paint();
    try {
      await backend.control(batchId, "skip", [sceneId]);
      toast(t("Skipping this scene; the run goes on."));
      setTimeout(() => follower.refresh(), 1500);
    } catch (e) {
      errorToast(e, t("Skip"));
    }
    busy = false;
    paint();
  }

  async function remove() {
    const file = follow.status?.transcode;
    if (!file || busy) return;
    const text = t("{size} will be freed. Stash streams the original again, or transcodes it live.", { size: bytes(file.size) });
    if (!(await confirmDialog({ title: t("Delete this scene's transcode?"), text, ok: t("Delete"), danger: true })).ok) return;
    busy = true;
    paint();
    try {
      const res = await backend.remove([file.hash]);
      toast(res.deleted ? t("Deleted {n}, freed {size}", { n: res.deleted, size: bytes(res.freed) }) : t("The transcode is being written right now and was left alone."), res.deleted ? "ok" : "error");
      fresh = false;
      follower.refresh();
    } catch (e) {
      errorToast(e, t("Remove"));
    }
    busy = false;
    paint();
  }

  const onClick = (e) => {
    const target = e.target.closest("[data-act]");
    const act = target?.dataset.act;
    switch (act) {
      case "open":
        open = true;
        fetchInfo();
        return paint();
      case "seek":
        return void checkSeek();
      case "cancel":
        open = false;
        return paint();
      case "recheck":
        return fetchInfo(true);
      case "quality": {
        const next = options && applyQuality(options, target.dataset.arg ?? "");
        if (next) options = next;
        else advanced = true;
        return paint();
      }
      case "start":
        return void start();
      case "stop":
        return void stopJob();
      case "skip":
        return void skip();
      case "remove":
        return void remove();
      case "reload":
        return location.reload();
    }
  };
  const onChange = (e) => {
    const ctl = e.target.closest("[data-change]");
    if (!ctl || !options) return;
    const name = ctl.dataset.change;
    if (name.startsWith("opt:")) {
      options = applyOptionChange(options, name.slice(4), ctl);
      paint();
    }
  };
  const onToggle = (e) => {
    const d = e.target;
    if (d.classList?.contains("tc-adv")) advanced = d.open;
  };
  el.addEventListener("click", onClick);
  el.addEventListener("change", onChange);
  el.addEventListener("toggle", onToggle, true);
  paint();

  return () => {
    disposed = true;
    follower.dispose();
    el.removeEventListener("click", onClick);
    el.removeEventListener("change", onChange);
    el.removeEventListener("toggle", onToggle, true);
  };
}
