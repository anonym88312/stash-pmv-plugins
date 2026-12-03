// "Cut clips" in the player: mark the parts you want (start / end from the video you're watching), collect them in a list
// and save them as new video files next to the original – separate or joined – which are then scanned into Stash.
// ffmpeg runs in the stashui backend (modes clip_cut / clip_status) as its own process.

import { esc, icon, toast, errorToast, openDrawer, store, fmtDuration } from "../ui.js";
import { t } from "../i18n.js";
import { gql, pathNameFilter } from "../api.js";
import { runBackend } from "../interactive.js";
import { parseTime } from "../audiox.js";
import { createCropper } from "../cropbox.js";
import { applyClipsDir } from "../clipsdir.js";
import { bindTrim } from "../trimbar.js";
import { fpsOf, fmtExact } from "../frames.js";

export const fmt = (sec) => {
  sec = Math.max(0, sec || 0);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = (sec % 60).toFixed(1).padStart(4, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
};

// Joined and cropped clips are re-encoded whatever is picked: while that is so, show "Exact" and lock the two choices, instead of
// a "Fast" that would be ignored. Returns { precise() = the user's own choice, sync() = look again }.
export function lockExact(el, precise, forced) {
  const radios = [...el.querySelectorAll("[data-q]")];
  const note = el.querySelector("[data-qnote]");
  const sync = () => {
    const on = forced();
    for (const q of radios) {
      q.checked = (q.value === "precise") === (on || precise);
      q.disabled = on;
      q.closest("label").classList.toggle("is-off", on);
    }
    note.hidden = !on;
  };
  radios.forEach((q) => q.addEventListener("change", () => q.checked && (precise = q.value === "precise")));
  sync();
  return { precise: () => precise, sync };
}

export function openClipCut(x, video) {
  const dur = (x.files[0] || {}).duration || 0;
  const key = "clipDraft." + x.id;
  let clips = store.get(key, []); // [{ start, end, name }]
  const opts = Object.assign({ precise: true, join: false, folder: "same", meta: true, upscale: false }, store.get("clipOpts", {}));
  let stopAt = null;
  let cropper = null; // the crop rectangle on the picture while "Crop / zoom in" is on
  let tb = null; // the timeline above the start / end fields
  const cropKey = "cropRect." + x.id;

  const d = openDrawer({
    dock: true,
    title: t("Cut clips"),
    body: `
      <p class="kb-hint">${t("Play or scrub the video, press “Here” at the start and the end of a part, then “Add clip”. Save all clips as new videos – the original stays untouched.")}</p>
      <div class="kb-music-range">
        <label class="kb-form-row"><span>${t("Start time")}</span><span class="kb-music-t"><input class="kb-field" data-from value="0:00.0"><button type="button" class="kb-btn is-ghost" data-here="from">${t("Here")}</button></span></label>
        <label class="kb-form-row"><span>${t("End")}</span><span class="kb-music-t"><input class="kb-field" data-to value="${fmt(Math.min(dur, 30))}"><button type="button" class="kb-btn is-ghost" data-here="to">${t("Here")}</button></span></label>
      </div>
      ${
        video
          ? `<div class="kb-crop-sec">
        <label class="kb-cut-opt"><input type="checkbox" data-cropon><span><b>${t("Crop / zoom in")}</b> ${t("– drag the frame on the picture to choose the part that is kept; the clip is saved as that part only")}</span></label>
        <div class="kb-crop-tools" data-croptools hidden>
          <div class="kb-crop-asp" data-asps>${[["0", "Free"], ["video", "Like the video"], ["1.7778", "16:9"], ["0.5625", "9:16"], ["1", "1:1"], ["0.8", "4:5"]].map(([v, l]) => `<button type="button" class="kb-chip" data-asp="${v}">${/^\d/.test(l) ? l : t(l)}</button>`).join("")}</div>
          <div class="kb-crop-row"><button type="button" class="kb-btn is-ghost" data-zoomprev>${icon("search")}${t("Preview the zoom")}</button><button type="button" class="kb-btn is-ghost" data-cropreset>${t("Whole picture")}</button><span class="kb-hint" data-cropinfo></span></div>
          <label class="kb-cut-opt"><input type="checkbox" data-upscale${opts.upscale ? " checked" : ""}><span>${t("Scale the part up to the height of the original (sharpness is not added)")}</span></label>
        </div>
      </div>`
          : ""
      }
      <div class="kb-cut-add"><button class="kb-btn is-primary" data-add>${icon("plus")}${t("Add clip")}</button><button class="kb-btn is-ghost" data-whole title="${esc(t("Start at 0:00, end at the end of the video"))}">${t("Whole video")}</button><button class="kb-btn is-ghost" data-mkclips title="${esc(t("Make clips from the markers of this video – with their own end, or a length you choose"))}">${t("Clips from markers")}</button><span class="kb-hint">${t("The whole video is {d}.", { d: esc(fmtDuration(dur)) })}</span></div>
      <div class="kb-cut-list" data-list></div>
      <div class="kb-cut-opts">
        <label class="kb-cut-opt"><input type="radio" name="kb-cut-q" value="fast" data-q${opts.precise ? "" : " checked"}><span><b>${t("Fast")}</b> ${t("– no re-encoding, same quality; the start snaps to the nearest earlier keyframe (can be a second or two off)")}</span></label>
        <label class="kb-cut-opt"><input type="radio" name="kb-cut-q" value="precise" data-q${opts.precise ? " checked" : ""}><span><b>${t("Exact")}</b> ${t("– re-encoded (H.264), frame-accurate, takes longer")}</span></label>
        <p class="kb-hint" data-qnote hidden>${t("Joined and cropped clips are always cut “Exact”.")}</p>
        <label class="kb-cut-opt"><input type="checkbox" data-join${opts.join ? " checked" : ""}><span>${t("Join all clips into one video")}</span></label>
        <label class="kb-cut-opt"><input type="checkbox" data-sub${opts.folder === "Clips" ? " checked" : ""}><span>${t("Put them in a subfolder “Clips” next to the original")}</span></label>
        <label class="kb-cut-opt"><input type="checkbox" data-meta${opts.meta ? " checked" : ""}><span>${t("Take over performers, tags and studio, and tag them “Clip”")}</span></label>
      </div>
      <div class="kb-job-bar" data-barwrap hidden><i data-bar style="width:0%"></i></div>
      <p class="kb-hint" data-note></p>`,
    onClose: () => {
      video && video.removeEventListener("timeupdate", onTime);
      cropper && cropper.destroy();
      tb && tb.destroy();
    },
    foot: `<button class="kb-btn is-ghost" data-clear>${t("Clear list")}</button><span class="kb-spacer"></span><button class="kb-btn is-primary" data-save>${icon("download")}${t("Save clips")}</button>`,
  });
  const el = d.el;
  const $ = (s) => el.querySelector(s);
  el.classList.add("kb-cut");
  applyClipsDir($("[data-sub]"));

  // the timeline: drag the ends to trim, drag the part to move it – the fields above keep working, the bar follows them
  const trimHost = document.createElement("div");
  trimHost.className = "kb-tb-host";
  $("[data-from]").closest(".kb-music-range").before(trimHost);
  tb = bindTrim(trimHost, {
    video,
    duration: dur,
    fps: fpsOf(x),
    from: $("[data-from]"),
    to: $("[data-to]"),
    parse: parseTime,
    format: fmtExact,
    compact: true,
    src: x.paths && x.paths.stream,
    sprite: x.paths && x.paths.vtt && x.paths.sprite ? { vtt: x.paths.vtt, url: x.paths.sprite } : null,
  });

  const now = () => (video ? video.currentTime : 0);
  el.querySelectorAll("[data-here]").forEach((b) => (b.onclick = () => ($(b.dataset.here === "from" ? "[data-from]" : "[data-to]").value = fmt(now()))));
  const keep = () => store.set(key, clips);
  const quality = lockExact(el, opts.precise, () => $("[data-join]").checked || clips.some((c) => c.crop));
  $("[data-join]").addEventListener("change", quality.sync);

  function paintList() {
    const total = clips.reduce((n, c) => n + (c.end - c.start), 0);
    $("[data-list]").innerHTML = clips.length
      ? clips
          .map(
            (c, i) => `<div class="kb-cut-row" data-i="${i}">
              <b>${i + 1}</b><span class="kb-cut-time">${fmt(c.start)} – ${fmt(c.end)} <small>${fmt(c.end - c.start)}</small>${c.crop ? `<em class="kb-cut-crop" title="${esc(t("This clip is saved as a part of the picture"))}">${icon("crop")}${Math.round(c.crop.w * 100)} × ${Math.round(c.crop.h * 100)} %</em>` : ""}</span>
              <input class="kb-field" data-name placeholder="${esc(t("Name (optional)"))}" value="${esc(c.name || "")}">
              <button class="kb-btn is-icon is-ghost" data-play title="${esc(t("Play this clip"))}">${icon("play")}</button>
              <button class="kb-btn is-icon is-ghost" data-edit title="${esc(t("Back into the start/end fields to change"))}">${icon("edit")}</button>
              <button class="kb-btn is-icon is-ghost" data-rm title="${esc(t("Remove"))}">${icon("close")}</button>
            </div>`
          )
          .join("") + `<p class="kb-hint">${t("{n} clips, {d} in total", { n: clips.length, d: fmt(total) })}</p>`
      : `<p class="kb-hint">${t("No clips yet.")}</p>`;
    $("[data-save]").disabled = !clips.length;
    quality.sync(); // a cropped clip in the list
  }
  paintList();

  $("[data-add]").onclick = () => {
    const a = parseTime($("[data-from]").value);
    const b = parseTime($("[data-to]").value);
    if (!(a >= 0) || !(b > a) || (dur && a >= dur)) return toast(t("Start/end don't fit – the end must be after the start"), "error");
    const clip = { start: a, end: dur ? Math.min(b, dur) : b, name: "" };
    if (cropper && $("[data-cropon]").checked) clip.crop = cropper.get();
    clips.push(clip);
    keep();
    paintList();
    // the next clip starts where this one ended
    $("[data-from]").value = fmt(b);
    $("[data-to]").value = fmt(dur ? Math.min(dur, b + 30) : b + 30);
  };
  $("[data-list]").addEventListener("click", (e) => {
    const row = e.target.closest("[data-i]");
    if (!row) return;
    const i = Number(row.dataset.i);
    const c = clips[i];
    if (e.target.closest("[data-rm]")) {
      clips.splice(i, 1);
      keep();
      paintList();
    } else if (e.target.closest("[data-edit]")) {
      $("[data-from]").value = fmt(c.start);
      $("[data-to]").value = fmt(c.end);
      clips.splice(i, 1);
      keep();
      paintList();
    } else if (e.target.closest("[data-play]") && video) {
      video.currentTime = c.start;
      stopAt = c.end;
      video.play().catch(() => {});
    }
  });
  $("[data-list]").addEventListener("input", (e) => {
    const row = e.target.closest("[data-i]");
    if (row && e.target.matches("[data-name]")) {
      clips[Number(row.dataset.i)].name = e.target.value;
      keep();
    }
  });
  const onTime = () => {
    if (stopAt != null && video.currentTime >= stopAt) {
      video.pause();
      stopAt = null;
    }
  };
  video && video.addEventListener("timeupdate", onTime);
  $("[data-mkclips]").onclick = () => import("./markerclips.js").then((m) => m.openMarkerClips({ sceneId: x.id }));
  $("[data-whole]").onclick = () => {
    $("[data-from]").value = fmt(0);
    $("[data-to]").value = fmt(dur);
  };

  // ---- Crop / zoom in ----
  const cropOn = $("[data-cropon]");
  if (cropOn) {
    const info = () => {
      const r = cropper.get();
      const w = video.videoWidth || (x.files[0] || {}).width || 0;
      const h = video.videoHeight || (x.files[0] || {}).height || 0;
      $("[data-cropinfo]").textContent = w ? t("Result: {w} × {h} pixels", { w: Math.round(r.w * w), h: Math.round(r.h * h) }) : "";
      store.set(cropKey, r);
    };
    cropOn.onchange = () => {
      if (cropOn.checked && !cropper) {
        cropper = createCropper(video, store.get(cropKey, null));
        cropper.onChange(info);
      }
      $("[data-croptools]").hidden = !cropOn.checked;
      if (cropper) {
        cropper.show(cropOn.checked);
        if (!cropOn.checked) cropper.zoom(false);
        if (cropOn.checked) (cropper.set({}, true), info());
      }
      $("[data-zoomprev]").classList.toggle("is-on", false);
    };
    $("[data-asps]").onclick = (e) => {
      const b = e.target.closest("[data-asp]");
      if (!b || !cropper) return;
      cropper.zoom(false);
      $("[data-zoomprev]").classList.remove("is-on");
      el.querySelectorAll("[data-asp]").forEach((q) => q.classList.toggle("is-on", q === b));
      cropper.setAspect(b.dataset.asp === "video" ? "video" : Number(b.dataset.asp));
    };
    $("[data-zoomprev]").onclick = (e) => {
      if (!cropper) return;
      const on = !cropper.zoomed;
      cropper.zoom(on);
      e.currentTarget.classList.toggle("is-on", on);
    };
    $("[data-cropreset]").onclick = () => {
      if (!cropper) return;
      cropper.zoom(false);
      $("[data-zoomprev]").classList.remove("is-on");
      cropper.set({ x: 0, y: 0, w: 1, h: 1 });
    };
  }
  $("[data-clear]").onclick = () => {
    clips = [];
    keep();
    paintList();
  };

  async function save() {
    if (!clips.length) return;
    const o = { precise: quality.precise(), join: $("[data-join]").checked, folder: $("[data-sub]").checked ? "Clips" : "same", meta: $("[data-meta]").checked, upscale: !!($("[data-upscale]") || {}).checked };
    store.set("clipOpts", o);
    const btns = el.querySelectorAll(".kb-drawer-foot .kb-btn");
    btns.forEach((b) => (b.disabled = true));
    $("[data-barwrap]").hidden = false;
    $("[data-bar]").style.width = "3%";
    try {
      const r = await runBackend({ mode: "clip_cut", scene_id: x.id, clips, precise: o.precise || o.join || clips.some((c) => c.crop), join: o.join, folder: o.folder, upscale: o.upscale, ref_w: (x.files[0] || {}).width || video.videoWidth || 0, ref_h: (x.files[0] || {}).height || video.videoHeight || 0 });
      let st;
      for (;;) {
        await new Promise((res) => setTimeout(res, 1200));
        st = await runBackend({ mode: "clip_status", job: r.job });
        $("[data-bar]").style.width = Math.max(3, Math.round((100 * (st.i || 0)) / (st.n || 1))) + "%";
        $("[data-note]").textContent = st.state === "running" ? t("Cutting clip {i} of {n} …", { i: Math.min(st.n, (st.i || 0) + 1), n: st.n || clips.length }) : "";
        if (st.state !== "running") break;
      }
      if (st.state === "error") throw new Error(st.error || "ffmpeg failed");
      $("[data-note]").textContent = t("Saved – Stash is scanning the new video(s) …");
      await intoStash(x, st.files, o);
      toast(t("{n} new video(s) saved and added to Stash", { n: st.files.length }), "ok");
      clips = [];
      keep();
      paintList();
      $("[data-note]").textContent = st.files.map((f) => f.split(/[\\/]/).pop()).join(", ");
    } catch (err) {
      errorToast(err, t("Cut clips"));
      $("[data-note]").textContent = "";
    } finally {
      $("[data-barwrap]").hidden = true;
      btns.forEach((b) => (b.disabled = false));
      $("[data-save]").disabled = !clips.length;
    }
  }
  $("[data-save]").onclick = save;
}

// Scan the new files, then give the scenes the original's performers, tags and studio, plus the tag "Clip"
// extra (optional): per file { tagIds } – more tags for that file's scene (used by clips from markers)
export async function intoStash(x, files, o, extra) {
  const job = (await gql(`mutation($i: ScanMetadataInput!) { metadataScan(input: $i) }`, { i: { paths: files } })).metadataScan;
  for (let i = 0; i < 150; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const j = await gql(`query($i: FindJobInput!) { findJob(input: $i) { status } }`, { i: { id: job } }).catch(() => ({ findJob: null }));
    if (!j.findJob || ["FINISHED", "CANCELLED", "FAILED"].includes(j.findJob.status)) break;
  }
  let tagId = null;
  if (o.meta) {
    const f = await gql(`query { findTags(tag_filter: { name: { value: "Clip", modifier: EQUALS } }, filter: { per_page: 1 }) { tags { id } } }`);
    tagId = f.findTags.tags[0] ? f.findTags.tags[0].id : (await gql(`mutation { tagCreate(input: { name: "Clip" }) { id } }`)).tagCreate.id;
  }
  // The scan can still be working when its job is gone from the list – look for each new scene for up to a minute
  // (comparing the file names loosely: case and accents' form don't matter), and say so if one never showed up
  const norm = (n) => String(n).normalize("NFC").toLowerCase();
  const missing = [];
  for (const [fi, f] of files.entries()) {
    const base = f.split(/[\\/]/).pop();
    let sc = null;
    for (let i = 0; i < 30 && !sc; i++) {
      const s = await gql(`query($f: SceneFilterType) { findScenes(scene_filter: $f, filter: { per_page: 10 }) { scenes { id files { path } } } }`, { f: { path: pathNameFilter(base) } });
      sc = s.findScenes.scenes.find((v) => v.files.some((fl) => norm(fl.path.split(/[\\/]/).pop()) === norm(base)));
      if (!sc) await new Promise((r) => setTimeout(r, 2000));
    }
    if (!sc) {
      missing.push(base);
      continue;
    }
    if (!o.meta) continue;
    const input = {
      id: sc.id,
      performer_ids: (x.performers || []).map((p) => p.id),
      tag_ids: [...new Set([...(x.tags || []).map((tg) => tg.id), tagId, ...((extra && extra[fi] && extra[fi].tagIds) || [])])],
      title: base.replace(/\.[^.]+$/, ""),
    };
    if (x.studio) input.studio_id = x.studio.id;
    await gql(`mutation($i: SceneUpdateInput!) { sceneUpdate(input: $i) { id } }`, { i: input });
  }
  if (missing.length) throw new Error(t("Stash hasn't added {list} yet, so performers, tags and studio could not be applied. Scan the folder in Tasks and edit the scene by hand.", { list: missing.join(", ") }));
}
