// Duplicates → Images. Pictures that look the same, side by side with their size, format and
// file size: keep the best copy, delete the rest – the same page as Duplicates → Scenes (accuracy, "Not duplicates",
// Select …, Delete selected).
//
// Stash makes perceptual hashes ("phashes") of images since 0.31 (Tasks → Generate previews → Perceptual hashes
// (images); when some images have none, this page starts that job with one tap and compares again when it is done).
// Stash has no duplicate search for images, so the page reads every image's phash (2,000 images per request, by id)
// and compares them here: the 64 bits are cut into 4 blocks of 16; two hashes that differ in at most d bits have one
// block that differs in at most d / 4 bits, so only images that share such a block are compared bit by bit. Groups are
// joined like Stash joins scenes: A like B and B like C puts all three in one group.
//
// Also listed: the same file in several places. Stash keeps identical files (same MD5) as ONE image with several files,
// so they never look like two images. Here each file is a copy. Deleting a copy that isn't the image's last one only
// takes that file (Stash's deleteFiles, or destroyFiles when the files stay on disk); when it is the image's main file,
// a copy that stays becomes the main file first (imageUpdate primary_file_id). The last copy goes with the image.

import { esc, icon, toast, errorToast, confirmDialog, menu, fmtBytes, fmtNum, plural, store } from "../ui.js";
import { t } from "../i18n.js";
import { gql, destroyItems, libraryChanged, routeSignal } from "../api.js";
import { roomHidden } from "../hidden.js";
import { caps } from "../caps.js";
import { app } from "../main.js";
import { onJobs, pokeJobs } from "../jobs.js";

const ACCURACY = [
  [0, "Exact"],
  [4, "High"],
  [8, "Medium"],
  [10, "Low"],
];
const PAGE = 30; // groups shown at a time
const READ = 2000; // images per request while reading the library
const DETAIL = 400; // images per request for the details of the copies in groups
const BATCH = 50; // images per delete request
const KEEP_MS = 10 * 60e3; // the library's phashes are kept this long (while nothing changed it)

let libCache = null; // { at, images: [{ id, files: [file ids, main first], pic, bits }] }
if (typeof window !== "undefined") window.addEventListener("stash:library-changed", () => (libCache = null));
let genJob = null; // { id, at, seen }: the "make the missing perceptual hashes" job started here

// The tabs of the Duplicates page (dupes.js shows them too)
export const dupeTabs = (kind) => `<div class="kb-head-tools"><div class="kb-seg" data-dupetabs>
    <a href="#/duplicates"${kind === "scene" ? ' class="is-on"' : ""}>${icon("film")}${t("Scenes")}</a>
    <a href="#/duplicates/images"${kind === "image" ? ' class="is-on"' : ""}>${icon("image")}${t("Images")}</a>
  </div></div>`;

// ---------- Comparing ----------

// Stash writes a phash as hex without leading zeros: "f0e1…" → [high 32 bits, low 32 bits]; null when there is none
export function phashBits(hex) {
  if (!hex || !/^[0-9a-f]{1,16}$/i.test(String(hex))) return null;
  const h = String(hex).padStart(16, "0");
  return [parseInt(h.slice(0, 8), 16) >>> 0, parseInt(h.slice(8), 16) >>> 0];
}
const pop32 = (x) => {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
};
export const phashDistance = (a, b) => pop32(a[0] ^ b[0]) + pop32(a[1] ^ b[1]);
// all 16-bit masks with at most r bits set
function masks(r) {
  const out = [0];
  for (let a = 0; a < 16 && r >= 1; a++) {
    out.push(1 << a);
    for (let b = a + 1; b < 16 && r >= 2; b++) {
      out.push((1 << a) | (1 << b));
      for (let c = b + 1; c < 16 && r >= 3; c++) out.push((1 << a) | (1 << b) | (1 << c));
    }
  }
  return out;
}

// bits: one entry per image ([hi, lo] or null). Returns the groups (arrays of indexes, 2 or more) whose hashes are at
// most `distance` bits apart, joined through each other. step(done 0..1) is awaited now and then so the page stays
// responsive; when it answers false the comparing stops (null).
export async function phashGroups(bits, distance, step) {
  const n = bits.length;
  const hi = new Uint32Array(n);
  const lo = new Uint32Array(n);
  const idx = [];
  for (let i = 0; i < n; i++) {
    if (!bits[i]) continue;
    hi[i] = bits[i][0];
    lo[i] = bits[i][1];
    idx.push(i);
  }
  const parent = new Int32Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;
  const find = (x) => {
    while (parent[x] !== x) x = parent[x] = parent[parent[x]];
    return x;
  };
  const join = (a, b) => {
    a = find(a);
    b = find(b);
    if (a !== b) parent[Math.max(a, b)] = Math.min(a, b);
  };
  const d = Math.max(0, Math.min(15, Math.floor(distance) || 0)); // (the page offers 0 to 10)
  if (!d) {
    const seen = new Map();
    for (const i of idx) {
      const k = hi[i] + ":" + lo[i];
      if (seen.has(k)) join(seen.get(k), i);
      else seen.set(k, i);
    }
  } else {
    const block = (i, b) => (b === 0 ? hi[i] >>> 16 : b === 1 ? hi[i] & 0xffff : b === 2 ? lo[i] >>> 16 : lo[i] & 0xffff);
    // per block: the images ordered by that block's value – the ones with value v are at[start[v] … start[v + 1] - 1]
    const start = [];
    const at = [];
    for (let b = 0; b < 4; b++) {
      const s = new Int32Array(65537);
      for (const i of idx) s[block(i, b) + 1]++;
      for (let v = 0; v < 65536; v++) s[v + 1] += s[v];
      const fill = s.slice(0, 65536);
      const a = new Int32Array(idx.length);
      for (const i of idx) a[fill[block(i, b)]++] = i;
      start.push(s);
      at.push(a);
    }
    const ms = masks(d >> 2);
    let t0 = Date.now();
    for (let k = 0; k < idx.length; k++) {
      const i = idx[k];
      for (let b = 0; b < 4; b++) {
        const v = block(i, b);
        const s = start[b];
        const a = at[b];
        for (let m = 0; m < ms.length; m++) {
          const u = v ^ ms[m];
          for (let p = s[u], e = s[u + 1]; p < e; p++) {
            const j = a[p];
            if (j <= i || find(i) === find(j)) continue; // (each pair once; already in one group)
            if (pop32(hi[i] ^ hi[j]) + pop32(lo[i] ^ lo[j]) <= d) join(i, j);
          }
        }
      }
      if (step && (k & 127) === 0 && Date.now() - t0 > 40) {
        if ((await step(k / idx.length)) === false) return null;
        t0 = Date.now();
      }
    }
  }
  const groups = new Map();
  for (const i of idx) {
    const r = find(i);
    if (groups.has(r)) groups.get(r).push(i);
    else groups.set(r, [i]);
  }
  return [...groups.values()].filter((g) => g.length > 1);
}

// ---------- Reading ----------

// Every image: its files (the main one first) and the phash of its pictures. A video "image" (an animated clip) has no
// image phash; its entry has no phash field at all, an image file without one has null.
const LIB_Q = `query($f: FindFilterType, $x: ImageFilterType) { findImages(filter: $f, image_filter: $x) { count
  images { id visual_files { ... on ImageFile { id phash: fingerprint(type: "phash") } ... on VideoFile { id } } } } }`;

async function readLibrary(onStep, signal) {
  const images = [];
  let last = 0;
  let total = 0;
  for (let first = true; ; first = false) {
    const x = last ? { id: { value: last, modifier: "GREATER_THAN" } } : {};
    const d = await gql(LIB_Q, { f: { per_page: READ, page: 1, sort: "id", direction: "ASC" }, x }, { signal });
    const r = d.findImages;
    if (first) total = r.count;
    for (const im of r.images || []) {
      const files = (im.visual_files || []).filter((f) => f && f.id);
      const withHash = files.find((f) => f.phash);
      images.push({ id: String(im.id), files: files.map((f) => String(f.id)), pic: files.some((f) => "phash" in f), bits: withHash ? phashBits(withHash.phash) : null });
      last = Math.max(last, Number(im.id) || 0);
    }
    onStep(images.length, Math.max(total, images.length));
    if ((r.images || []).length < READ) break;
  }
  return { at: Date.now(), images };
}

const DETAIL_Q = `query($ids: [ID!], $f: FindFilterType) { findImages(ids: $ids, filter: $f) { images { id title paths { thumbnail } galleries { id title }
  visual_files { ... on ImageFile { id path basename size width height format mod_time zip_file { id } } ... on VideoFile { id path basename size width height format mod_time zip_file { id } } } } } }`;

async function readDetails(ids, onStep, signal) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += DETAIL) {
    const d = await gql(DETAIL_Q, { ids: ids.slice(i, i + DETAIL), f: { per_page: -1 } }, { signal });
    for (const im of d.findImages.images || []) out.set(String(im.id), im);
    onStep(Math.min(ids.length, i + DETAIL), ids.length);
  }
  return out;
}

// One copy per file of an image
const copiesOf = (im) =>
  (im.visual_files || [])
    .filter((f) => f && f.id)
    .map((f, i) => ({
      key: im.id + ":" + f.id,
      iid: String(im.id),
      fid: String(f.id),
      main: i === 0,
      w: f.width || 0,
      h: f.height || 0,
      size: Number(f.size) || 0,
      fmt: String(f.format || "").toUpperCase(),
      path: f.path || "",
      base: f.basename || "",
      mtime: Date.parse(f.mod_time || "") || 0,
      zip: !!f.zip_file,
      title: im.title || "",
      thumb: (im.paths || {}).thumbnail || "",
      galleries: (im.galleries || []).map((g) => g.title).filter(Boolean),
    }));

// The best copy first: most pixels, then the biggest file. Among equal ones a copy inside a zip stays (Stash can't
// delete it from the zip: the next scan would bring it back), then the image's main file.
const px = (c) => c.w * c.h;
const better = (a, b) => px(b) - px(a) || b.size - a.size || Number(b.zip) - Number(a.zip) || Number(b.main) - Number(a.main) || Number(a.iid) - Number(b.iid) || Number(a.fid) - Number(b.fid);
const keyOf = (copies) => copies.map((c) => c.key).sort().join(",");

// Rules for ticking copies in every group (copies sorted best first, the first one has the Best badge)
const RULES = [
  { label: "Select nothing", pick: () => [] },
  { label: "Select all but the best in each group", pick: (g) => g.slice(1) },
  { label: "Select all but the largest file in each group", pick: (g) => g.filter((c) => c !== g.reduce((a, b) => (b.size > a.size ? b : a))) },
  { label: "Select the oldest file in each group", pick: (g) => [g.reduce((a, b) => (b.mtime < a.mtime ? b : a))] },
  { label: "Select the newest file in each group", pick: (g) => [g.reduce((a, b) => (b.mtime > a.mtime ? b : a))] },
];
// the copies of a file that is in several places, but the best one of each
const sameFileRest = (g) => {
  const by = new Map();
  g.forEach((c) => (by.get(c.iid) || by.set(c.iid, []).get(c.iid)).push(c));
  return [...by.values()].filter((a) => a.length > 1).flatMap((a) => a.slice(1));
};
// the copies of one format – only in groups that also have another one, so a group never loses every copy to this rule
const formatRule = (fmt) => ({ text: fmt, pick: (g) => (new Set(g.map((c) => c.fmt)).size > 1 ? g.filter((c) => c.fmt === fmt) : []) });

const sleep0 = () => new Promise((r) => setTimeout(r, 0));

// ---------- The page ----------

export function render(main) {
  let distance = store.get("dupImgDistance", 0);
  if (!ACCURACY.some(([v]) => v === distance)) distance = 0;
  let lib = null;
  let groups = []; // [{ key, copies }]
  let shown = PAGE;
  let busy = false;
  let loadSeq = 0;
  let reading = false; // the library is being read (a new accuracy waits for it, see the click handler)
  const ignored = new Set(store.get("dupImgIgnore", []));
  const picked = new Set(); // keys of ticked copies
  const failed = new Map(); // key → why it couldn't be deleted (on its card until the list is read again)
  const files = new Map(); // image id → its copies, the main file first (also the ones not shown)

  main.innerHTML = `
    <header class="kb-head"><div class="kb-head-title">
      <h1 class="kb-h1">${t("Duplicates")}</h1>
      <p class="kb-sub">${t("Pictures that look the same, side by side – and the same file in several places. Keep the best copy and delete the rest.")}</p>
    </div>${dupeTabs("image")}</header>
    <div class="kb-ptools">
      <span class="kb-hint">${t("Accuracy")}</span>
      <div class="kb-seg" data-acc>${ACCURACY.map(([v, l]) => `<button type="button" data-v="${v}"${v === distance ? ' class="is-on"' : ""}>${t(l)}</button>`).join("")}</div>
    </div>
    <p class="kb-hint kb-dupe-hashes" data-hashes hidden></p>
    <div class="kb-dupe-bulk" data-bulk hidden></div>
    <div data-list><div class="kb-loading">${t("Loading …")}</div></div>`;
  const list = main.querySelector("[data-list]");
  const bulk = main.querySelector("[data-bulk]");
  const hashes = main.querySelector("[data-hashes]");
  const visibleGroups = () => groups.filter((g) => !ignored.has(g.key));
  const pickedIn = (g) => g.copies.filter((c) => picked.has(c.key));
  const loading = (text) => (list.innerHTML = `<div class="kb-loading">${esc(text)}</div>`);

  async function load(fresh) {
    const my = ++loadSeq;
    const signal = routeSignal();
    const live = () => my === loadSeq && main.isConnected;
    try {
      if (!lib || fresh) {
        lib = !fresh && libCache && Date.now() - libCache.at < KEEP_MS ? libCache : null;
        if (!lib) {
          loading(t("Reading the images …"));
          reading = true;
          let read;
          try {
            read = await readLibrary((n, all) => live() && loading(t("Reading the images … {n} of {all}", { n: fmtNum(n), all: fmtNum(all) })), signal);
          } finally {
            reading = false;
          }
          if (!live()) return;
          lib = libCache = read;
        }
      }
      paintHashes();
      const n = lib.images.filter((x) => x.bits).length;
      loading(t("Comparing {n} images …", { n: fmtNum(n) }));
      const comps = await phashGroups(lib.images.map((x) => x.bits), distance, async (f) => {
        if (!live()) return false;
        loading(t("Comparing {n} images …", { n: fmtNum(n) }) + " " + Math.round(f * 100) + " %");
        await sleep0();
      });
      if (!comps || !live()) return;
      const raw = comps.map((g) => g.map((i) => lib.images[i]));
      const inOne = new Set(raw.flat());
      lib.images.forEach((x) => x.files.length > 1 && !inOne.has(x) && raw.push([x])); // the same file in several places
      const ids = [...new Set(raw.flat().map((x) => x.id))];
      const det = ids.length ? await readDetails(ids, (k, all) => live() && loading(t("Reading the details of {n} images …", { n: fmtNum(all) }) + ` ${fmtNum(k)} / ${fmtNum(all)}`), signal) : new Map();
      if (!live()) return;
      files.clear();
      groups = raw
        .map((g) => {
          const copies = g.flatMap((x) => {
            const im = det.get(x.id);
            if (!im) return [];
            const cs = copiesOf(im);
            files.set(x.id, cs);
            return cs.filter((c) => !roomHidden({ path: c.path })); // (hidden folders stay out, like on the Scenes tab)
          });
          return copies.sort(better);
        })
        .filter((cs) => cs.length > 1)
        .map((copies) => ({ key: keyOf(copies), copies }))
        .sort((a, b) => a.copies[0].path.localeCompare(b.copies[0].path, undefined, { numeric: true }));
    } catch (e) {
      if (!live() || (e && e.name === "AbortError")) return;
      list.innerHTML = `<div class="kb-empty"><b>${t("Couldn't search for duplicates")}</b><p>${esc(e.message)}</p></div>`;
      return;
    }
    shown = PAGE;
    picked.clear();
    failed.clear();
    paint();
  }

  // The line about the perceptual hashes: how many images have none yet (and the button that makes them)
  async function paintHashes() {
    if (!lib) return;
    const cp = await caps();
    if (!main.isConnected) return;
    const pics = lib.images.filter((x) => x.pic).length;
    const missing = lib.images.filter((x) => x.pic && !x.bits).length;
    let html = "";
    if (!cp.imagePhashes) html = esc(t("This Stash can't compare images by how they look (Stash 0.31 and newer can): only the same file in several places is found."));
    else if (genJob) html = `${esc(t("Making the perceptual hashes …"))} <b data-genpct></b>`;
    else if (missing) html = `${esc(t("{n} of {m} images have no perceptual hash yet and can't be compared.", { n: fmtNum(missing), m: fmtNum(pics) }))} <button type="button" class="kb-btn" data-gen>${icon("bolt")}${t("Make them now")}</button>`;
    else if (pics) html = esc(t("All {n} images compared.", { n: fmtNum(pics) }));
    hashes.innerHTML = html;
    hashes.hidden = !html;
  }

  async function makeHashes(btn) {
    btn.disabled = true;
    try {
      const d = await gql(`mutation($i: GenerateMetadataInput!) { metadataGenerate(input: $i) }`, { i: { imagePhashes: true } });
      genJob = { id: String(d.metadataGenerate), at: Date.now(), seen: false };
      toast(t("Making the perceptual hashes – the images are compared again when they are done."), "ok");
      pokeJobs();
    } catch (e) {
      errorToast(e, "Generate");
    }
    paintHashes();
  }

  // the job started above: its progress on the line; when it is done, everything is read and compared again
  const stopJobs = onJobs((jobs, done) => {
    if (!genJob) return;
    const j = jobs.find((x) => String(x.id) === genJob.id);
    if (j) {
      genJob.seen = true;
      const pct = main.querySelector("[data-genpct]");
      if (pct) pct.textContent = j.progress != null && j.progress >= 0 ? Math.round(j.progress * 100) + " %" : "";
      return;
    }
    if (genJob.seen || done.some((x) => String(x.id) === genJob.id) || Date.now() - genJob.at > 10000) {
      genJob = null;
      if (main.isConnected) load(true);
    }
  });

  // The bar above the list: rules for ticking, and deleting what is ticked (in all groups, also those further down)
  function paintBulk(status) {
    const visible = visibleGroups();
    bulk.hidden = !visible.length;
    if (!visible.length) return (bulk.innerHTML = "");
    const n = visible.reduce((c, g) => c + pickedIn(g).length, 0);
    bulk.innerHTML = `
      <button type="button" class="kb-btn" data-rules${busy ? " disabled" : ""}>${t("Select …")}</button>
      <span class="kb-hint">${status ? esc(status) : n ? t("{n} selected", { n }) : ""}</span>
      <button type="button" class="kb-btn is-danger" data-bulkdel${!n || busy ? " disabled" : ""}>${icon("trash")}${t("Delete selected ({n})", { n })}</button>`;
  }

  const dims = (c) => [c.w && c.h ? `${c.w}×${c.h}` : "", c.fmt].filter(Boolean).join(" · ");
  const notes = (c) =>
    [(files.get(c.iid) || []).length > 1 ? t("Identical file in {n} places", { n: files.get(c.iid).length }) : "", c.zip ? t("In a zip file") : ""].filter(Boolean).join(" · ");

  function paint() {
    const visible = visibleGroups();
    const hiddenN = groups.filter((g) => ignored.has(g.key)).length;
    paintBulk();
    if (!visible.length) {
      const back = hiddenN ? `<p><button type="button" class="kb-btn" data-unignore>${t("Show {n} hidden groups again", { n: hiddenN })}</button></p>` : "";
      list.innerHTML = `<div class="kb-empty"><b>${t("No duplicates found")}</b><p>${t("Images are compared by their perceptual hashes – Stash makes them with Tasks → Generate previews → Perceptual hashes (images). A lower accuracy finds more (and more false matches).")}</p>${back}</div>`;
      return;
    }
    list.innerHTML =
      `<p class="kb-hint">${plural(visible.length, "group", "groups")}${hiddenN ? ` · <button type="button" class="kb-linkbtn" data-unignore>${t("Show {n} hidden groups again", { n: hiddenN })}</button>` : ""}</p>` +
      visible
        .slice(0, shown)
        .map(
          (g) => `<section class="kb-card kb-dupe" data-key="${esc(g.key)}">
            <div class="kb-dupe-row is-pics">${g.copies
              .map((c, i) => {
                const note = notes(c);
                return `<article class="kb-dupe-item${i === 0 ? " is-best" : ""}${picked.has(c.key) ? " is-picked" : ""}" data-ck="${esc(c.key)}">
                  <a class="kb-dupe-thumb is-pic" href="#/image/${esc(c.iid)}" data-view>${c.thumb ? `<img alt="" loading="lazy" src="${esc(c.thumb)}">` : ""}${i === 0 ? `<span class="kb-dupe-badge">${t("Best")}</span>` : ""}</a>
                  <b title="${esc(c.title || c.base)}">${esc(c.title || c.base || "#" + c.iid)}</b>
                  <small>${esc(dims(c))}</small>
                  <small><b>${esc(fmtBytes(c.size))}</b>${c.galleries.length ? " · " + esc(c.galleries.slice(0, 2).join(", ")) : ""}</small>
                  <small class="kb-dupe-path" title="${esc(c.path)}">${esc(c.path)}</small>
                  ${note ? `<small class="kb-dupe-note">${esc(note)}</small>` : ""}
                  ${failed.has(c.key) ? `<small class="kb-dupe-fail" title="${esc(failed.get(c.key))}">${esc(failed.get(c.key))}</small>` : ""}
                  <div class="kb-dupe-itemacts">
                    <label class="kb-check"><input type="checkbox" data-pick="${esc(c.key)}"${picked.has(c.key) ? " checked" : ""}${busy ? " disabled" : ""}>${t("Select")}</label>
                    <button type="button" class="kb-btn is-ghost kb-pdanger" data-del="${esc(c.key)}"${busy ? " disabled" : ""}>${icon("trash")}${t("Delete")}</button>
                  </div>
                </article>`;
              })
              .join("")}</div>
            <div class="kb-dupe-actions">
              <button type="button" class="kb-btn is-ghost" data-ignore>${t("Not duplicates")}</button>
              <button type="button" class="kb-btn is-danger" data-keepbest${busy ? " disabled" : ""}>${icon("trash")}${t("Keep the best, delete {n}", { n: g.copies.length - 1 })}</button>
            </div>
          </section>`,
        )
        .join("") +
      (visible.length > shown ? `<div class="kb-more-wrap"><button type="button" class="kb-btn" data-more>${t("Show more")}</button></div>` : "");
  }

  // Copies that are gone: off the groups (a group with one copy left isn't a duplicate any more), off their image
  function forget(gone) {
    const keys = new Set(gone.map((c) => c.key));
    groups = groups.map((g) => ({ key: g.key, copies: g.copies.filter((c) => !keys.has(c.key)) })).filter((g) => g.copies.length > 1);
    groups.forEach((g) => (g.key = keyOf(g.copies)));
    for (const c of gone) {
      picked.delete(c.key);
      failed.delete(c.key);
      const left = (files.get(c.iid) || []).filter((x) => x.key !== c.key);
      files.set(c.iid, left);
      const entry = lib && lib.images.find((x) => x.id === c.iid);
      if (entry) {
        entry.files = entry.files.filter((f) => f !== c.fid);
        if (!entry.files.length) lib.images.splice(lib.images.indexOf(entry), 1);
      }
    }
  }

  const failText = (msg) =>
    /file name too long/i.test(msg) ? t("The file name is too long for Stash to mark it for deletion – shorten the name or delete the file by hand.") : t("Couldn't delete: {msg}", { msg });

  // Deletes copies: an image whose every copy goes is deleted (several at once); otherwise only those files go and the
  // image keeps the others. Asks first. Returns how many went.
  async function removeCopies(chosen, title, warning) {
    if (!chosen.length) return 0;
    const byImage = new Map();
    chosen.forEach((c) => (byImage.get(c.iid) || byImage.set(c.iid, []).get(c.iid)).push(c));
    const whole = [];
    const part = [];
    byImage.forEach((cs, iid) => ((files.get(iid) || cs).every((x) => cs.includes(x)) ? whole.push(iid) : part.push(cs)));
    const partN = part.reduce((n, cs) => n + cs.length, 0);
    const zips = chosen.filter((c) => c.zip).length;
    const r = await confirmDialog({
      title,
      text: [
        warning,
        partN ? t("Extra copies of pictures that stay: {n} – only those files go, the pictures keep another copy.", { n: partN }) : "",
        zips ? t("Inside zip files: {n} – Stash takes them off its list, but the zip stays as it is and the next scan finds them again.", { n: zips }) : "",
        t("The images are removed from Stash. Without deleting the files, the next scan adds them again."),
      ]
        .filter(Boolean)
        .join(" "),
      checkbox: t("Delete the files from disk too"),
      ok: t("Delete"),
      danger: true,
    });
    if (!r.ok) return 0;
    busy = true;
    const total = chosen.length;
    let done = 0;
    let bad = 0;
    const status = () => paintBulk(t("Deleting {i} of {n} …", { i: done, n: total }));
    const copiesOfImages = (ids) => ids.flatMap((id) => byImage.get(id));
    const failAll = (cs, msg) => {
      cs.forEach((c) => {
        failed.set(c.key, msg);
        picked.add(c.key); // (stays ticked: "Delete selected" tries it again)
      });
      bad += cs.length;
    };
    try {
      // whole images: in batches; Stash undoes a whole batch when one can't be deleted – then that batch goes one by one
      for (let i = 0; i < whole.length; i += BATCH) {
        const ids = whole.slice(i, i + BATCH);
        status();
        try {
          await destroyItems("image", ids, r.checked);
          forget(copiesOfImages(ids));
        } catch (e) {
          for (const id of ids) {
            try {
              await destroyItems("image", [id], r.checked);
              forget(byImage.get(id));
            } catch (e2) {
              failAll(byImage.get(id), failText(e2.message || String(e2)));
            }
            done += byImage.get(id).length;
            status();
          }
          continue;
        }
        done += copiesOfImages(ids).length;
      }
      // single copies: the main file handed over first (Stash deletes no main file), then the files
      for (const cs of part) {
        status();
        const all = files.get(cs[0].iid) || [];
        const stay = all.find((x) => !cs.includes(x));
        try {
          if (stay && cs.some((c) => c.main)) {
            await gql(`mutation($i: ImageUpdateInput!) { imageUpdate(input: $i) { id } }`, { i: { id: cs[0].iid, primary_file_id: stay.fid } });
            all.forEach((x) => (x.main = x === stay));
            files.set(cs[0].iid, [stay, ...all.filter((x) => x !== stay)]);
          }
          await gql(`mutation($ids: [ID!]!) { ${r.checked ? "deleteFiles" : "destroyFiles"}(ids: $ids) }`, { ids: cs.map((c) => c.fid) });
          forget(cs);
        } catch (e) {
          const msg = String((e && e.message) || e);
          failAll(cs, !r.checked && /destroyFiles/.test(msg) ? t("This Stash can only take this copy off together with its file (“Delete the files from disk too”).") : failText(msg));
        }
        done += cs.length;
      }
      if (part.length) libraryChanged();
      if (bad) toast(t("{n} deleted, {m} couldn't be deleted – they stay selected", { n: total - bad, m: bad }), "error");
      else toast(r.checked ? t("Deleted, files included") : t("Removed from Stash"), "ok");
    } catch (e) {
      errorToast(e, "Delete");
    } finally {
      busy = false;
      paint();
    }
    return total - bad;
  }

  main.addEventListener("click", async (e) => {
    const seg = e.target.closest("[data-acc] [data-v]");
    if (seg) {
      store.set("dupImgDistance", (distance = Number(seg.dataset.v)));
      seg.parentElement.querySelectorAll("[data-v]").forEach((b) => b.classList.toggle("is-on", b === seg));
      return reading ? undefined : load(); // (while the library is read, that read compares with the new accuracy)
    }
    const gen = e.target.closest("[data-gen]");
    if (gen) return makeHashes(gen);
    if (e.target.closest("[data-more]")) {
      shown += PAGE;
      return paint();
    }
    if (e.target.closest("[data-unignore]")) {
      ignored.clear();
      store.set("dupImgIgnore", []);
      return paint();
    }
    const rules = e.target.closest("[data-rules]");
    if (rules) {
      const vis = visibleGroups();
      const formats = [...new Set(vis.filter((g) => new Set(g.copies.map((c) => c.fmt)).size > 1).flatMap((g) => g.copies.map((c) => c.fmt)))].filter(Boolean).sort();
      const items = RULES.map(({ label, pick }) => ({ label: t(label), pick }));
      if (vis.some((g) => sameFileRest(g.copies).length)) items.push({ label: t("Select the extra copies of files that are in several places"), pick: sameFileRest });
      formats.forEach((f) => items.push({ label: t("Select the {format} copies in groups with other formats", { format: f }), pick: formatRule(f).pick }));
      menu(
        rules,
        items.map(({ label, pick }) => ({
          label,
          run: () => {
            picked.clear();
            visibleGroups().forEach((g) => pick(g.copies).forEach((c) => picked.add(c.key)));
            paint();
          },
        })),
      );
      return;
    }
    if (e.target.closest("[data-bulkdel]")) {
      const sel = visibleGroups().map(pickedIn).filter((p) => p.length);
      const n = sel.reduce((c, p) => c + p.length, 0);
      const all = visibleGroups().filter((g) => pickedIn(g).length === g.copies.length).length;
      return removeCopies(sel.flat(), t("Delete {n} selected images?", { n }), all ? t("In {n} groups every copy is selected – nothing of them will be left.", { n: all }) : "");
    }
    const card = e.target.closest("[data-key]");
    if (!card) return;
    const g = groups.find((x) => x.key === card.dataset.key);
    if (!g) return;
    if (e.target.closest("[data-view]")) {
      // the viewer's next / previous go through this group's pictures (compare them big)
      const ids = [...new Set(g.copies.map((c) => c.iid))];
      const at = e.target.closest("[data-ck]");
      app.context = { kind: "image", pieces: ids.map((id) => ({ kind: "image", id })), index: Math.max(0, ids.indexOf(at ? at.dataset.ck.split(":")[0] : ids[0])) };
      return;
    }
    if (busy) return;
    if (e.target.closest("[data-ignore]")) {
      ignored.add(g.key);
      g.copies.forEach((c) => picked.delete(c.key));
      store.set("dupImgIgnore", [...ignored]);
      return paint();
    }
    if (e.target.closest("[data-keepbest]")) {
      const rest = g.copies.slice(1);
      return removeCopies(rest, t("Keep the best copy and delete {n}?", { n: rest.length }));
    }
    const del = e.target.closest("[data-del]");
    if (del) {
      const c = g.copies.find((x) => x.key === del.dataset.del);
      if (c) removeCopies([c], t("Delete “{name}”?", { name: c.title || c.base || "#" + c.iid }));
    }
  });

  main.addEventListener("change", (e) => {
    const box = e.target.closest("[data-pick]");
    if (!box) return;
    if (box.checked) picked.add(box.dataset.pick);
    else picked.delete(box.dataset.pick);
    box.closest("[data-ck]").classList.toggle("is-picked", box.checked);
    paintBulk();
  });

  load();
  return () => {
    stopJobs();
    loadSeq++; // a read still running stops
  };
}
