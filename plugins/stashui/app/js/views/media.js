// Shared browsing building block: toolbar, filters, tabs (scenes/images/galleries),
// salon hanging, multi-select with actions. State lives in the URL.

import { esc, icon, store, previewVolume, debounce, seed, errorToast, toast, plural, fmtNum, confirmDialog, promptDialog, starsHtml, ratingFilterSteps } from "../ui.js";
import { filterOf, QUERY_KEYS, loadPlaylists, savePlaylists, labelsFor, linkOf } from "../playlists.js";
import { t } from "../i18n.js";
import { generatePreviews } from "../genprev.js";
import { findItems, findForQueue, QUEUE_MAX, QUEUE_PAGE, findIds, favoriteTagId, setFavorite, bulkUpdate, destroyItems, gql, updatePerformer } from "../api.js";
import { ensureTiers, hasTiers } from "../tiers.js";
import { restrictIds, critInfo, critKinds, parseCrit, critStr, critText, sortByCrit, openCritFilter } from "../ratingx.js";
import { TIERS } from "../versusx.js";
import { toPiece, Hang, WALL_PLAY_STEPS, wallPlayCount } from "../pieces.js";
import { app, setQuery, go, setQueueCount } from "../main.js";
import { tagPicker } from "./tagpicker.js";
import { perfPicker, hasPerformers } from "./perfpicker.js";
import { studioPicker, studiosCache } from "./studiopicker.js";
import { openEditor, openQuickTags, deleteWithConfirm } from "./edit.js";
import { loadStashFilters, stashFilter } from "../stashfilters.js";
import { hasSources, extendPage, mountSlots, registerList } from "../ext.js";
import { getDef, defButton } from "../defsort.js";
import { capsNow } from "../caps.js";
import { MIX_KINDS, MIX_SORTS, mixPager } from "../mixlist.js"; // the "Both" tab
import { openAdvFilter, parseAdv, advStr, advCount, andInto } from "../advfilter.js";
import { flipPreviewMode } from "../display.js";

export const KIND_NAME = { scene: ["Scene", "Scenes"], image: ["Image", "Images"], gallery: ["Gallery", "Galleries"], both: ["Both", "Both"] }; // (both)
// Unit words for counts ("12 scenes") – separate from the titles above, other languages need that
export const KIND_UNIT = { scene: ["scene", "scenes"], image: ["image", "images"], gallery: ["gallery", "galleries"], both: ["item", "items"] }; // (both)

const SORTS = {
  scene: [["created_at", "Recently added"], ["date", "Date"], ["last_played_at", "Last watched"], ["play_count", "Most watched"], ["rating", "Rating"], ["duration", "Duration"], ["framerate", "Frame rate"], ["title", "Title"], ["filesize", "File size"], ["path", "Path"], ["random", "Random"]],
  image: [["created_at", "Recently added"], ["date", "Date"], ["rating", "Rating"], ["o_counter", "O counter"], ["title", "Title"], ["filesize", "File size"], ["path", "Path"], ["random", "Random"]],
  gallery: [["created_at", "Recently added"], ["date", "Date"], ["rating", "Rating"], ["images_count", "Image count"], ["title", "Title"], ["path", "Path"], ["random", "Random"]],
  both: MIX_SORTS, // the sorts scenes and images share
};

// Read the filter state from the URL
function readState(q, kind, defaults) {
  const d = defaults || {};
  return {
    q: q.q || "",
    sort: q.sort || d.sort || (SORTS[kind].some(([k]) => k === "created_at") ? "created_at" : "path"),
    dir: q.dir || d.dir || (["title", "path"].includes(q.sort || d.sort) ? "ASC" : "DESC"),
    tags: (q.tags || "").split(",").filter(Boolean),
    xtags: (q.xtags || "").split(",").filter(Boolean),
    perfs: (q.perfs || "").split(",").filter(Boolean),
    pany: q.pany === "1",
    studios: (q.studios || "").split(",").filter(Boolean),
    xstudios: (q.xstudios || "").split(",").filter(Boolean),
    rating: Number(q.rating || 0),
    fav: q.fav === "1",
    played: q.played || "",
    ori: q.ori || "",
    res: q.res || "",
    len: q.len || "",
    ia: q.ia || "",
    tier: (q.tier || "").split(",").filter(Boolean),
    crit: q.crit || "",
    adv: q.adv || "",
    seed: q.seed || "",
  };
}

// Build the Stash filter. base: the page's restriction (folder, tag, gallery). (Shared with the playlists.)
const buildFilter = (kind, st, base) => filterOf(kind, st, app.favId, base);
// a filter with one part of a list in parts (opts.parts) – copies, neither is changed
const partOf = (filter, part) => andInto(JSON.parse(JSON.stringify(filter)), JSON.parse(JSON.stringify(part)));
let dropBar = null; // the shrinking toolbar's watchers of the last list page (one page at a time)

export function mediaBrowser(host, opts) {
  // opts: { kinds, query, base(kind) → { filter, tagId }, defaults, counts: {kind: n}, onCount(kind, n), persist }
  // parts(kind) → [filter, …]: the list in parts, one after another (all of the first, then all
  // of the next …), each on top of the other filters and in the chosen order; onParts([count, …]) once they're counted
  const kinds = opts.kinds;
  let lastParts = null; // (the parts of the list on screen: Play and "Select all" follow them too)
  let loadSeq = 0;
  let kind = kinds.includes(opts.query.kind) ? opts.query.kind : opts.initialKind || kinds[0];
  // the sort order kept with "Make default" (per page and kind) beats the page's own default
  const defKey = (k) => (opts.page || "list") + ":" + k;
  const userDef = (k) => {
    const [sort, dir] = getDef(defKey(k)).split("|");
    return sort ? { sort, dir } : null;
  };
  const defaultsOf = (k) => Object.assign({}, opts.defaults && opts.defaults[k], userDef(k) || {});
  let st = readState(opts.query, kind, defaultsOf(kind));
  let hang = null;
  let defPaint = null;
  let sf = null; // a saved filter from Stash, applied on top: { id, name, kind, filter, skipped }
  let sfPending = null; // (being fetched)
  // The Stash filter is an AND on top of the filters set here
  const bf = (k, s, b) => {
    const f = buildFilter(k, s, b);
    if (sf && k === sf.kind && Object.keys(sf.filter).length) andInto(f, sf.filter);
    return f;
  };
  let filterOpen = !!(st.tags.length || st.xtags.length || st.perfs.length || st.studios.length || st.xstudios.length || st.rating || st.fav || st.played || st.ori || st.res || st.len || st.ia || st.tier.length || st.crit || st.adv);
  let unfloat = null; // stops the floating Filter panel following the toolbar
  const rowH = () => store.get("rowHeight", 250);
  // the "Both" tab – scenes and images in one list, merged in the chosen order (mixlist.js);
  // each kind gets its own filter, the actions work on each kind's part of the selection
  const mixed = () => kind === "both";
  let mixNow = null; // (the merged list on screen: each kind's total, for the viewer's counter)
  const subFilter = (k) => bf(k, st, opts.base ? opts.base(k) : null);
  const mixFetch = (find, o) => (k, page, per) => findItems(k, Object.assign({}, find, { page, per_page: per }), subFilter(k), null, o);
  const byKind = (pieces) => {
    if (!mixed()) return new Map([[kind, pieces]]);
    const m = new Map();
    pieces.forEach((p) => (m.get(p.kind) || m.set(p.kind, []).get(p.kind)).push(p));
    return m;
  };

  host.innerHTML = `
    <div class="kb-browser">
      <div class="kb-toolbar">
        ${kinds.length > 1 ? `<div class="kb-seg kb-kinds" role="tablist">${kinds.map((k) => `<button role="tab" data-kind="${k}"${k === "both" ? ` title="${esc(t("Videos and pictures in one list"))}"` : ""}>${t(KIND_NAME[k][1])} <span data-kcount="${k}"></span></button>`).join("")}</div>` : ""}
        ${opts.search === false ? "" : `<label class="kb-search">${icon("search")}<input class="kb-field" type="search" data-q placeholder="${t("Search this view")}" value="${esc(st.q)}"></label>`}
        <select class="kb-field" data-sort aria-label="${t("Sort order")}"></select>
        <button class="kb-btn is-icon" data-dir title="${t("Reverse direction")}" aria-label="${t("Reverse direction")}"></button>
        <button type="button" class="kb-btn" data-shuffle hidden title="${t("A new random order (the one you have stays when you come back to this page)")}">${icon("shuffle")}<span>${t("Shuffle")}</span></button>
        <button class="kb-btn" data-filter>${icon("filter")}<span>${t("Filter")}</span></button>
        <span class="kb-xtool" data-xtool></span>
        <span class="kb-spacer"></span>
        ${kinds.includes("scene") ? `<span class="kb-seg" data-viewseg hidden title="${esc(t("How scenes are shown"))}"><button type="button" data-view="tiles">${t("Tiles")}</button><button type="button" data-view="cards">${t("Cards")}</button><button type="button" data-view="wall" title="${esc(t("Like the wall of classic Stash: tight tiles, every preview in view plays by itself"))}">${t("Wall")}</button></span>` : ""}
        ${kinds.includes("scene") ? `<button type="button" class="kb-btn is-ghost" data-auto title="${t("All previews in view play by themselves, like the wall of classic Stash")}"></button>` : ""}
        ${kinds.includes("scene") ? `<select class="kb-field kb-wallplay" data-wallplay hidden title="${esc(t("How many wall previews play at once. Fewer is smoother on a phone; kept for this browser"))}" aria-label="${esc(t("Previews playing at once"))}">${WALL_PLAY_STEPS.map((n) => `<option value="${n}">${n} ${t("playing")}</option>`).join("")}</select>` : ""}
        ${kinds.includes("scene") ? `<button type="button" class="kb-btn is-ghost" data-mute title="${t("Sound in hover previews")}"></button>` : ""}
        ${kinds.includes("scene") ? `<label class="kb-range" title="${t("Preview volume")}"><input type="range" min="0" max="1" step="0.05" data-vol value="${previewVolume()}" aria-label="${t("Preview volume")}"></label>` : ""}
        <label class="kb-range" title="${t("Thumbnail size")}">${icon("image")}<input type="range" min="130" max="480" step="10" data-rowh value="${rowH()}" aria-label="${t("Size")}"></label>
        ${opts.playlist ? `<select class="kb-field kb-plpick" data-plpick hidden title="${t("Your saved filters – the playlists made from this list")}" aria-label="${t("Saved filters")}"></select>` : ""}
        ${opts.playlist ? `<button class="kb-btn" data-plsave title="${t("Keep these filters as a playlist – it always shows what matches them now")}">${icon("queue")}<span>${opts.query.pl ? t("Save playlist") : t("Save as playlist")}</span></button>` : ""}
        <button class="kb-btn" data-play title="${t("Play everything as a queue")}">${icon("play")}<span>${t("Play")}</span></button>
        <button class="kb-btn is-icon" data-select title="${t("Select")}" aria-label="${t("Select")}">${icon("select")}</button>
        <button type="button" class="kb-btn is-icon kb-tbmore" data-tbmore title="${t("All tools")}" aria-label="${t("All tools")}">${icon("sliders")}</button>
      </div>
      <div class="kb-filters" data-filters hidden></div>
      <p class="kb-hint kb-sfnote" data-sfnote hidden></p>
      <div class="kb-xbar" data-xbar></div>
      <p class="kb-resultline" data-result></p>
      <div data-empty></div>
      <div data-hang></div>
    </div>`;
  const $ = (s) => host.querySelector(s);

  // on a phone, the toolbar stuck at the top while scrolling shrinks to one row – search,
  // Shuffle, Filter – and a button that opens all the tools again (until back at the top of the page)
  (function compactBar() {
    if (dropBar) dropBar();
    const tb = $(".kb-toolbar");
    if (!tb || !window.IntersectionObserver) return;
    const narrow = matchMedia("(max-width: 700px)");
    // the space the whole toolbar takes stays (in the mark above it), so nothing below moves when it shrinks
    const mark = document.createElement("div");
    mark.className = "kb-tb-mark";
    tb.before(mark);
    // a line right under the toolbar's own place (mark + toolbar keep one height, so it never moves): the bar shrinks
    // once the whole toolbar has been scrolled past, when the space it leaves is already out of sight
    const edge = document.createElement("div");
    edge.className = "kb-tb-edge";
    tb.after(edge);
    let past = false;
    const paint = () => {
      if (!tb.isConnected) return drop();
      const on = narrow.matches && past && !tb.classList.contains("is-expanded");
      if (on === tb.classList.contains("is-compact")) return;
      // the browser's scroll anchoring would move the page by the height the bar loses (near the top: to where the
      // bar grows again, a loop) – it stays off while the bar and the mark swap that height
      const root = document.documentElement;
      root.style.overflowAnchor = "none";
      const y = scrollY;
      const h1 = tb.offsetHeight;
      tb.classList.toggle("is-compact", on);
      mark.style.height = on ? Math.max(0, h1 - tb.offsetHeight) + "px" : "";
      if (Math.abs(scrollY - y) > 1) scrollTo(scrollX, y);
      requestAnimationFrame(() => requestAnimationFrame(() => { root.style.overflowAnchor = ""; }));
    };
    const io = new IntersectionObserver(([en]) => {
      past = !en.isIntersecting && en.boundingClientRect.top < 0;
      if (!past) tb.classList.remove("is-expanded");
      paint();
    });
    const drop = () => {
      io.disconnect();
      if (narrow.removeEventListener) narrow.removeEventListener("change", paint);
      if (dropBar === drop) dropBar = null;
    };
    dropBar = drop;
    io.observe(edge);
    if (narrow.addEventListener) narrow.addEventListener("change", paint);
    tb.addEventListener("click", (e) => {
      if (!e.target.closest("[data-tbmore]")) return;
      tb.classList.toggle("is-expanded");
      paint();
    });
  })();

  // Places for extension plugins: a bar above the list, buttons in the toolbar (ctx follows kind, filters and count)
  let lastFilter = {};
  let lastSort = st.sort;
  let lastRestricted = false;
  let lastCount = null;
  const slotBase = () => ({ page: opts.page || "", params: opts.params || {}, kind, filter: lastFilter, sort: lastSort, dir: st.dir, q: st.q, restricted: lastRestricted, count: lastCount });
  const slotBar = mountSlots("list.bar", $("[data-xbar]"), slotBase(), { reload: () => load() });
  const slotTool = mountSlots("list.toolbar", $("[data-xtool]"), slotBase(), { reload: () => load() });
  const pushSlots = () => {
    slotBar.set(slotBase());
    slotTool.set(slotBase());
  };
  // Open list: an extension source that registers or calls invalidate() later is asked again for the pages already loaded
  let pageLog = [];
  const unregister = registerList({
    async reextend(prefix) {
      const h = hang;
      const log = pageLog;
      if (!h || !log.length) return;
      const all = [];
      for (const e of log) {
        const list = await extendPage(Object.assign({}, e.ctx), prefix);
        list.forEach((x) => all.push({ before: x.before == null ? null : e.ctx.kind + ":" + x.before, last: e.last, piece: x.piece }));
      }
      if (h !== hang) return;
      h.replaceExtras(prefix, all);
      h.opts.onLoaded && h.opts.onLoaded(h);
    },
  });

  // Sound in the hover previews: the same switch as on the home page and in Settings → Player and previews
  // Tiles (justified rows) or cards (picture with details) for scenes – kept in this browser
  const cardsOn = () => kind === "scene" && !!store.get("sceneCards", false);
  // a third way, the Wall of classic Stash (kept in this browser like the others)
  const wallOn = () => kind === "scene" && !!store.get("sceneWall", false);
  const viewNow = () => (wallOn() ? "wall" : cardsOn() ? "cards" : "tiles");
  const paintView = () => {
    const seg = $("[data-viewseg]");
    if (!seg) return;
    seg.hidden = kind !== "scene";
    seg.querySelectorAll("[data-view]").forEach((b) => b.classList.toggle("is-on", b.dataset.view === (kind === "scene" ? viewNow() : "tiles")));
  };
  const paintMute = () => {
    const b = $("[data-mute]");
    if (!b) return;
    const on = store.get("previewSound", true);
    b.innerHTML = `${icon(on ? "volume" : "mute")}<span>${on ? t("Sound on") : t("Muted")}</span>`;
    b.setAttribute("aria-pressed", !on);
    b.hidden = kind !== "scene" && !mixed(); // (the Both tab has previews too)
    $("[data-vol]").parentElement.hidden = b.hidden;
  };

  const paintAuto = () => {
    const b = $("[data-auto]");
    if (!b) return;
    const on = store.get("previewMode", "on") === "auto";
    b.innerHTML = `${icon("play")}<span>${t("Autoplay")}</span>`;
    b.setAttribute("aria-pressed", on);
    b.classList.toggle("is-on", on);
    b.hidden = (kind !== "scene" && !mixed()) || wallOn(); // (the wall plays by itself; the Both tab has previews too)
    // the wall's "N playing" in its place
    const w = $("[data-wallplay]");
    if (w) {
      w.hidden = !wallOn();
      w.value = String(wallPlayCount());
    }
  };

  function renderTools() {
    host.querySelectorAll("[data-kind]").forEach((b) => {
      b.classList.toggle("is-on", b.dataset.kind === kind);
      b.setAttribute("aria-selected", b.dataset.kind === kind);
    });
    const sortSel = $("[data-sort]");
    // Stash 0.32: galleries and images can be sorted by the age of their performers
    const cn = capsNow();
    const newer = cn && cn.v32 && kind !== "scene" && !mixed() ? [["performer_age", "Performer age"]] : []; // (not for both)
    const sorts = SORTS[kind].concat(newer, (opts.extraSorts && opts.extraSorts[kind]) || []);
    sortSel.innerHTML = sorts.map(([k, name]) => `<option value="${k}">${t(name)}</option>`).join("");
    sortSel.value = sorts.some(([k]) => k === st.sort) ? st.sort : sorts[0][0];
    // a sort by a criterion of the detailed rating (the entries are added when the criteria are known)
    if (String(st.sort).startsWith("crit:")) {
      sortSel.insertAdjacentHTML("beforeend", `<option value="${esc(st.sort)}">${t("Detailed")}: ${esc(t(st.sort.slice(5)))}</option>`);
      sortSel.value = st.sort;
    }
    if (critKinds(kind))
      critInfo(kind).then((info) => {
        const names = info.names.filter((n) => info.have.has(n));
        if (!names.length || $("[data-sort]") !== sortSel || !sortSel.isConnected) return;
        sortSel.insertAdjacentHTML("beforeend", names.filter((n) => !sortSel.querySelector(`option[value="${CSS.escape("crit:" + n)}"]`)).map((n) => `<option value="${esc("crit:" + n)}">${t("Detailed")}: ${esc(t(n))}</option>`).join(""));
        sortSel.value = st.sort;
      }).catch(() => {});
    st.sort = sortSel.value;
    if (!defPaint) defPaint = defButton($("[data-dir]"), () => defKey(kind), () => st.sort + "|" + st.dir); // (Random too: the page then opens in a new random order every time)
    defPaint();
    $("[data-dir]").innerHTML = st.dir === "ASC" ? "↑" : "↓";
    $("[data-dir]").hidden = st.sort === "random";
    $("[data-shuffle]").hidden = st.sort !== "random"; // Random keeps its order; this makes a new one
    $("[data-filter]").classList.toggle("is-on", filterOpen);
    $("[data-play]").hidden = kind === "gallery";
    paintMute();
    paintAuto();
    paintView();
    if ($("[data-plsave]")) $("[data-plsave]").hidden = kind === "gallery";
    renderFilters();
  }

  let picker = null;
  function renderFilters() {
    const box = $("[data-filters]");
    box.hidden = !filterOpen;
    if (!filterOpen) return;
    box.innerHTML = `
      <div class="kb-tagpick" data-tp></div>
      <div class="kb-tagpick kb-perfpick" data-pp hidden></div>
      <div class="kb-tagpick kb-studiopick" data-sp hidden></div>
      <label class="kb-lab">${t("Rating from")}
        <select class="kb-field" data-f="rating"><option value="0">${t("any")}</option>${ratingFilterSteps().map(([n, l]) => `<option value="${n}">${l}</option>`).join("")}</select></label>
      ${kind === "scene" ? `<label class="kb-lab">${t("Watched")}
        <select class="kb-field" data-f="played"><option value="">${t("any")}</option><option value="yes">${t("watched")}</option><option value="no">${t("never")}</option><option value="resume">${t("started")}</option></select></label>
      <label class="kb-lab">${t("Resolution")}
        <select class="kb-field" data-f="res"><option value="">${t("any")}</option><option value="WEB_HD">${t("720p and up")}</option><option value="STANDARD_HD">${t("1080p and up")}</option><option value="QUAD_HD">4K</option></select></label>
      <label class="kb-lab">${t("Funscript")}
        <select class="kb-field" data-f="ia"><option value="">${t("any")}</option><option value="yes">${t("with (The Handy)")}</option><option value="no">${t("without")}</option></select></label>
      <label class="kb-lab">${t("Duration")}
        <select class="kb-field" data-f="len"><option value="">${t("any")}</option><option value="short">${t("under 1 min")}</option><option value="mid">${t("1–10 min")}</option><option value="long">${t("over 10 min")}</option></select></label>` : ""}
      ${kind !== "gallery" ? `<label class="kb-lab">${t("Format")}
        <select class="kb-field" data-f="ori"><option value="">${t("any")}</option><option value="PORTRAIT">${t("Portrait")}</option><option value="LANDSCAPE">${t("Landscape")}</option><option value="SQUARE">${t("Square")}</option></select></label>` : ""}
      ${critKinds(kind) ? `<div class="kb-lab kb-critfilter" data-cf hidden><span>${t("Detailed")}</span><button type="button" class="kb-btn" data-critopen>${icon("sliders")}<span data-crittext>${st.crit ? esc(critText(parseCrit(st.crit))) : t("Criteria …")}</span></button></div>` : ""}
      ${kind !== "gallery" && !mixed() ? `<div class="kb-lab kb-tierfilter" data-tf hidden><span>${t("Tier")}</span><span class="kb-seg kb-tierchips">${TIERS.map((x) => `<button type="button" data-tier="${x.k}" class="${st.tier.includes(x.k) ? "is-on" : ""}" style="--tc:${x.color}">${x.k}</button>`).join("")}</span></div>` : ""}
      <label class="kb-check"><input type="checkbox" data-f="fav"${st.fav ? " checked" : ""}>${t("Favorites only")}</label>
      ${mixed() ? "" : `<button type="button" class="kb-btn${st.adv ? " is-on" : ""}" data-advopen title="${t('Any field of Stash: title, path, dates, counts, codec …')}">${icon("sliders")}<span>${st.adv ? t("Advanced ({n})", { n: advCount(kind, st.adv) }) : t("Advanced …")}</span></button>`}
      <button class="kb-btn is-ghost" data-clear>${t("Reset")}</button>`;
    box.querySelectorAll("select[data-f]").forEach((s) => (s.value = st[s.dataset.f] || (s.dataset.f === "rating" ? "0" : "")));
    // the tier filter only shows when there are tiers (Versus has been played)
    if (critKinds(kind))
      critInfo(kind).then((info) => {
        const cf = box.querySelector("[data-cf]");
        if (cf) cf.hidden = !info.have.size && !st.crit;
      }).catch(() => {});
    ensureTiers().then(() => {
      const tf = box.querySelector("[data-tf]");
      if (tf) tf.hidden = !hasTiers(kind) && !st.tier.length;
    });
    picker = tagPicker(box.querySelector("[data-tp]"), {
      include: st.tags,
      exclude: st.xtags,
      allowExclude: true,
      placeholder: t("Add tag (right-click a tag to exclude it)"),
      onChange: (inc, exc) => {
        st.tags = inc;
        st.xtags = exc;
        apply();
      },
    });
    // Performers – only when the library has any
    const pp = box.querySelector("[data-pp]");
    hasPerformers().then((yes) => {
      if (!yes && !st.perfs.length) return;
      pp.hidden = false;
      perfPicker(pp, {
        include: st.perfs,
        any: st.pany,
        onChange: (ids, any) => {
          st.perfs = ids;
          st.pany = any;
          apply();
        },
      });
    });

    // Studios – only when the library has any (a studio's own page already is that filter)
    const sp = box.querySelector("[data-sp]");
    studiosCache().then((all) => {
      if ((!all.length && !st.studios.length && !st.xstudios.length) || (opts.base && (opts.base(kind) || {}).filter && opts.base(kind).filter.studios)) return;
      sp.hidden = false;
      studioPicker(sp, {
        include: st.studios,
        out: st.xstudios,
        allowExclude: true,
        multi: true,
        placeholder: t("Add studio (right-click a studio to exclude it)"),
        onChange: (ids, not) => {
          st.studios = ids;
          st.xstudios = not;
          apply();
        },
      });
    }).catch(() => {});
  }

  // The filters as URL parameters (also what a playlist keeps)
  const queryOf = () => ({
    q: st.q,
    sort: st.sort,
    dir: st.dir,
    tags: st.tags.join(","),
    xtags: st.xtags.join(","),
    perfs: st.perfs.join(","),
    pany: st.pany && st.perfs.length > 1 ? "1" : "",
    studios: st.studios.join(","),
    xstudios: st.xstudios.join(","),
    rating: st.rating || "",
    fav: st.fav ? "1" : "",
    played: st.played,
    ori: st.ori,
    res: st.res,
    len: st.len,
    ia: st.ia,
    tier: st.tier.join(","),
    crit: st.crit,
    adv: st.adv,
  });
  // Saved filters: the playlists of this kind and Stash's own saved filters – one click applies it here
  function paintSfNote() {
    const n = $("[data-sfnote]");
    if (!n) return;
    n.hidden = !sf;
    if (!sf) return;
    n.innerHTML = `${esc(t("Stash filter “{name}” is applied on top.", { name: sf.name }))}${sf.skipped.length ? " " + esc(t("Not supported, left out: {list}", { list: sf.skipped.join(", ") })) : ""} <button type="button" class="kb-btn is-ghost" data-sfoff>${t("Remove it")}</button>`;
  }
  if (opts.playlist) {
    Promise.all([loadPlaylists().catch(() => []), loadStashFilters(kind).catch(() => [])])
      .then(([list, stash]) => {
        const pick = $("[data-plpick]");
        const mine = list.filter((p) => (p.kind === "image" ? "image" : "scene") === kind);
        if (!pick || (!mine.length && !stash.length)) return;
        pick.innerHTML =
          `<option value="">${t("Saved filters")}</option>` +
          mine.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join("") +
          (stash.length ? `<optgroup label="${esc(t("Saved in Stash"))}">${stash.map((x) => `<option value="sf:${esc(x.id)}">${esc(x.name)}</option>`).join("")}</optgroup>` : "");
        pick.value = opts.query.sf && stash.some((x) => String(x.id) === String(opts.query.sf)) ? "sf:" + opts.query.sf : mine.some((p) => p.id === opts.query.pl) ? opts.query.pl : "";
        pick.hidden = false;
        pick.onchange = () => {
          if (pick.value.startsWith("sf:")) return go(`${kind === "image" ? "images" : "scenes"}?sf=${encodeURIComponent(pick.value.slice(3))}`);
          const pl = mine.find((p) => p.id === pick.value);
          if (pl) go(linkOf(pl).slice(2));
          else if (sf) go(kind === "image" ? "images" : "scenes"); // "Saved filters" again: back to the plain list
        };
      })
      .catch(() => {});
  }
  let plId = opts.query.pl || ""; // opened from a playlist: "Save playlist" changes that one
  function persistQuery() {
    setQuery(Object.assign({ kind: kinds.length > 1 ? kind : "" }, queryOf(), { seed: st.sort === "random" ? st.seed : "", pl: plId, sf: sf ? sf.id : "" }));
  }

  // ---------- Keep the filters as a playlist ----------
  async function savePlaylist() {
    if (sf) return toast(t("A Stash filter can't be kept as a playlist – remove it first, or set the filters here."), "error");
    try {
      const list = await loadPlaylists();
      const cur = list.find((p) => p.id === plId);
      const name = ((await promptDialog({ title: cur ? t("Save playlist") : t("Save as playlist"), label: cur ? t("Name – a new name renames the playlist") : t("Name – the playlist keeps these filters and always shows what matches them now"), value: cur ? cur.name : "", ok: t("Save") })) || "").trim();
      if (!name) return;
      const query = {};
      const all = queryOf();
      QUERY_KEYS.forEach((k) => all[k] && (query[k] = String(all[k])));
      const labels = await labelsFor(st);
      // the same name → that one is replaced; a playlist opened here with a new name → renamed
      let pl = list.find((p) => p.name.toLowerCase() === name.toLowerCase()) || cur || null;
      if (pl) Object.assign(pl, { name, kind, query, labels, changed: Date.now() });
      else list.push((pl = { id: Date.now().toString(36), name, kind, query, labels, created: Date.now() }));
      await savePlaylists(list);
      plId = pl.id;
      persistQuery();
      const b = $("[data-plsave] span");
      if (b) b.textContent = t("Save playlist");
      toast(t("Playlist “{name}” saved", { name }), "ok", { label: t("Playlists"), run: () => go("playlists") });
    } catch (e) {
      errorToast(e, "Playlist");
    }
  }

  function apply() {
    persistQuery();
    load();
  }

  function load() {
    if (sfPending) {
      const p = sfPending;
      sfPending = null;
      return p.then(load);
    }
    if (hang) hang.destroy();
    exitSelect();
    const base = opts.base ? opts.base(kind) : null;
    if (st.sort === "random" && !st.seed) {
      st.seed = seed().replace("random_", "");
      // the order goes into the address too, so the page built again (Back to it, a reload)
      // shows the same random order – and Back's scroll memory lands on the same scenes – instead of a new shuffle
      persistQuery();
    }
    const filter = mixed() ? {} : bf(kind, st, base); // (the Both tab filters each kind on its own)
    const sort = st.sort === "random" ? "random_" + st.seed : st.sort;
    let mixP = null; // (the Both tab's merged list)
    $("[data-result]").textContent = "";
    $("[data-empty]").innerHTML = "";
    lastFilter = filter;
    lastSort = sort;
    lastCount = null;
    pageLog = [];
    const box = $("[data-hang]");
    let critAll = null;
    // a list in parts – counted once; then page after page of the first part, then of the next
    // (a part's last page can be short: the next part starts on the next page)
    const parts = opts.parts ? opts.parts(kind) : null;
    lastParts = parts;
    const myLoad = ++loadSeq;
    let partCounts = null;
    let cur = { i: 0, page: 1 };
    let prevRaw = null; // the last raw item of the previous page (for extensions)
    // Cards of extension plugins for this page (ext.js) – none when no plugin has registered a source.
    // Every page is kept (pageLog): invalidate() asks the sources again for them.
    const extras = async (page, count, items, restricted) => {
      const prev = prevRaw;
      prevRaw = items.length ? items[items.length - 1] : prev;
      lastRestricted = restricted;
      const ctx = { page: opts.page || "", params: opts.params || {}, kind, sort, dir: st.dir, q: st.q, filter, restricted, pageNumber: page, perPage: 60, count, items, prev };
      pageLog.push({ ctx, last: items.length ? kind + ":" + items[items.length - 1].id : null });
      if (!hasSources()) return undefined;
      const list = await extendPage(ctx);
      return list.map((x) => ({ before: x.before == null ? null : kind + ":" + x.before, piece: x.piece })); // (the card list keys items as kind:id)
    };
    hang = new Hang(box, {
      rowHeight: rowH(),
      zipper: true,
      cards: cardsOn,
      wall: wallOn,
      fetchPage: async (page) => {
        await ensureTiers(); // (the badge on the cards, and the tier filter)
        if (mixed()) {
          // the Both tab – page after page of the two lists merged
          if (page === 1 || !mixP) mixNow = mixP = mixPager({ fetch: mixFetch({ q: st.q || undefined, sort, direction: st.dir }), sort: st.sort, dir: st.dir, seed: st.seed });
          const got = await mixP.next(60);
          return { count: mixP.count || 0, pieces: got.map((g) => toPiece(g.kind, g.raw, app.favId)) };
        }
        const ids = await restrictIds(kind, st); // tier and detailed-rating filters (and "sorted by a criterion": those that have it)
        if (String(st.sort).startsWith("crit:")) {
          // Stash can't sort by a criterion: the ids of everything that matches come once (just ids), are ordered here,
          // and only the page you look at is fetched in full
          const critOf = (f) => findIds(kind, { q: st.q || undefined, per_page: -1 }, f, ids).then((r) => sortByCrit(kind, st.sort.slice(5), r.items, st.dir));
          if (!critAll) critAll = (parts ? Promise.all(parts.map((p) => critOf(partOf(filter, p)))).then((ls) => [].concat(...ls)) : critOf(filter)).then((l) => l.map((x) => x.id)); // (each part ordered on its own)
          const order = await critAll;
          const pageIds = order.slice((page - 1) * 60, page * 60);
          const got = pageIds.length ? await findItems(kind, { per_page: pageIds.length }, {}, pageIds) : { items: [] };
          const byId = new Map(got.items.map((x) => [x.id, x]));
          const raws = pageIds.map((id) => byId.get(id)).filter(Boolean);
          return { count: order.length, pieces: raws.map((x) => toPiece(kind, x, app.favId)), extras: await extras(page, order.length, raws, !!ids) };
        }
        if (parts) {
          // the list in parts
          if (!partCounts) {
            partCounts = Promise.all(parts.map((p) => findItems(kind, { q: st.q || undefined, per_page: 0 }, partOf(filter, p), ids).then((r) => r.count)));
            partCounts.then((c) => myLoad === loadSeq && opts.onParts && opts.onParts(c)).catch(() => {});
          }
          const counts = await partCounts;
          const total = counts.reduce((a, b) => a + b, 0);
          while (cur.i < parts.length) {
            const { i, page: pg } = cur;
            if ((pg - 1) * 60 >= counts[i]) {
              cur = { i: i + 1, page: 1 };
              continue;
            }
            const r = await findItems(kind, { q: st.q || undefined, page: pg, per_page: 60, sort, direction: st.dir }, partOf(filter, parts[i]), ids);
            cur = r.items.length < 60 ? { i: i + 1, page: 1 } : { i, page: pg + 1 };
            if (r.items.length) return { count: total, pieces: r.items.map((x) => toPiece(kind, x, app.favId)), extras: await extras(page, total, r.items, !!ids) };
          }
          return { count: total, pieces: [], extras: await extras(page, total, [], !!ids) };
        }
        const r = await findItems(kind, { q: st.q || undefined, page, per_page: 60, sort, direction: st.dir }, filter, ids);
        return { count: r.count, pieces: r.items.map((x) => toPiece(kind, x, app.favId)), extras: await extras(page, r.count, r.items, !!ids) };
      },
      onLoaded: (h) => {
        $("[data-result]").textContent = h.count ? plural(h.count, KIND_UNIT[kind][0], KIND_UNIT[kind][1]) : "";
        const kc = host.querySelector(`[data-kcount="${kind}"]`);
        if (kc) kc.textContent = fmtNum(h.count);
        // (above the list, not instead of it: cards from extension plugins may still be there)
        $("[data-empty]").innerHTML = h.count
          ? ""
          : `<div class="kb-empty${h.extras.length ? " is-slim" : ""}"><b>${t("Nothing found")}</b><p>${
              filterOpen || st.q ? t("Nothing matches this search and these filters. Loosen the filters or reset them.") : t("Nothing here yet.")
            }</p>${filterOpen || st.q ? `<button class="kb-btn" data-clearall>${t("Reset filters")}</button>` : ""}</div>`;
        lastCount = h.count;
        pushSlots();
        opts.onCount && opts.onCount(kind, h.count);
      },
      onError: (e) => errorToast(e, "Couldn't load"),
      onOpen: (p, i, h) => openPiece(p, i, h),
      onSelect: (set, h) => renderBulk(set, h),
    });
  }

  // Load the counts of the other tabs once
  if (kinds.length > 1) {
    kinds.forEach(async (k) => {
      try {
        const cnt = (k2) => findItems(k2, { per_page: 0 }, buildFilter(k2, readState({}, k2), opts.base ? opts.base(k2) : null)).then((x) => x.count);
        const r = { count: k === "both" ? (await Promise.all(MIX_KINDS.map(cnt))).reduce((a, b) => a + b, 0) : await cnt(k) }; // (both)
        const kc = host.querySelector(`[data-kcount="${k}"]`);
        if (kc && k !== kind) kc.textContent = fmtNum(r.count);
        opts.onCount && opts.onCount(k, r.count);
      } catch (e) { /* count only */ }
    });
  }

  function openPiece(p, i, h) {
    app.context = { kind: p.kind, pieces: h.pieces, index: i, hang: h };
    if (mixed() && mixNow && mixNow.counts) app.context.kindCount = mixNow.counts; // (the Both tab)
    if (p.kind === "scene") go("scene/" + p.id);
    else if (p.kind === "image") go("image/" + p.id);
    else go("gallery/" + p.id);
  }

  // ---------- Selection & actions ----------

  let bulkEl = null;
  let bulkSlots = null;
  function exitSelect() {
    if (hang) hang.clearSelection();
    if (bulkSlots) bulkSlots.destroy();
    bulkSlots = null;
    if (bulkEl) bulkEl.remove();
    bulkEl = null;
  }
  function renderBulk(set, h) {
    if (!set.size) {
      if (bulkSlots) bulkSlots.destroy();
      bulkSlots = null;
      if (bulkEl) bulkEl.remove();
      bulkEl = null;
      return;
    }
    if (!bulkEl) {
      bulkEl = document.createElement("div");
      bulkEl.className = "kb-bulk";
      bulkEl.innerHTML = `<span class="kb-dc" data-bm1></span><span class="kb-xbulk" data-xbulk></span><span class="kb-dc" data-bm2></span>`;
      document.body.appendChild(bulkEl);
      bulkEl.addEventListener("click", onBulk);
      // buttons of extension plugins: ctx.ids() is the selection as it is now
      bulkSlots = mountSlots("bulk.actions", bulkEl.querySelector("[data-xbulk]"), { page: opts.page || "", params: opts.params || {}, kind, ids: () => (hang ? hang.selectedPieces().map((p) => p.id) : []), pieces: () => (hang ? hang.selectedPieces() : []) }, { reload: () => load() });
    }
    bulkEl.querySelector("[data-bm1]").innerHTML = `<b>${t("{what} selected", { what: plural(set.size, "item", "items") })}</b>
      <button class="kb-btn" data-b="all">${h.done ? t("Select all") : h.count ? t("Select all {n} results", { n: fmtNum(h.count) }) : t("Select all loaded")}</button>
      <button class="kb-btn" data-b="fav"><span class="kb-dotmini"></span>${t("Favorite")}</button>
      <button class="kb-btn" data-b="unfav">${t("Remove favorite")}</button>
      <button class="kb-btn" data-b="edit">${icon("edit")}${t("Edit")}</button>
      ${kind === "image" && opts.page === "performer" && set.size === 1 ? `<button class="kb-btn" data-b="perfimg" title="${t("Cut a square out of this picture and use it as the performer's photo")}">${icon("camera")}${t("Set as performer image")}</button>` : ""}
      ${kind !== "gallery" ? `<button class="kb-btn" data-b="genprev" title="${t("Makes the missing hover previews, timeline images and thumbnails of just these items")}">${t("Generate previews")}</button>` : ""}
      ${kind !== "gallery" ? `<button class="kb-btn" data-b="queue">${icon("queue")}${t("Add to queue")}</button>` : ""}
      <button class="kb-btn is-danger" data-b="delete">${icon("trash")}${t("Delete")}</button>`;
    bulkEl.querySelector("[data-bm2]").innerHTML = `<span class="kb-spacer"></span><button class="kb-btn" data-b="none">${t("Done")}</button>`;
    if (bulkSlots) bulkSlots.set({ kind, count: set.size });
  }
  // After editing several items: only their cards are drawn again – the list stays where it is (a full reload would start
  // again at the top with the first page)
  async function refreshItems(ids, k = kind) {
    const h = hang;
    try {
      const r = await findItems(k, { per_page: Math.max(1, ids.length) }, {}, ids); // (k, the Both tab's kinds)
      if (h !== hang) return;
      r.items.forEach((x) => h.update(toPiece(k, x, app.favId)));
      exitSelect();
    } catch (err) {
      load();
    }
  }
  async function onBulk(e) {
    const b = e.target.closest("[data-b]");
    if (!b || !hang) return;
    const pieces = hang.selectedPieces();
    const ids = pieces.map((p) => p.id);
    try {
      switch (b.dataset.b) {
        case "all": {
          if (hang.done || !hang.count) return hang.selectAll();
          // not everything is loaded: the ids of everything that matches come in one go (just ids), so the selection covers all of it
          b.disabled = true;
          try {
            const base = opts.base ? opts.base(kind) : null;
            const find = { q: st.q || undefined, per_page: -1 };
            let r;
            if (mixed()) // (the Both tab: both kinds)
              r = { items: [].concat(...(await Promise.all(MIX_KINDS.map((k) => findIds(k, find, subFilter(k), null).then((x) => x.items.map((y) => ({ key: k + ":" + y.id }))))))) };
            else {
              const f = bf(kind, st, base);
              const rid = await restrictIds(kind, st);
              // (a list in parts – all of its parts)
              r = lastParts ? { items: [].concat(...(await Promise.all(lastParts.map((p) => findIds(kind, find, partOf(f, p), rid).then((x) => x.items))))) } : await findIds(kind, find, f, rid);
            }
            hang.selectKeys(r.items.map((x) => x.key || kind + ":" + x.id));
            toast(t("{n} selected", { n: fmtNum(r.items.length) }), "ok");
          } finally {
            b.disabled = false;
          }
          return;
        }
        case "none": return exitSelect();
        case "fav":
        case "unfav": {
          const on = b.dataset.b === "fav";
          for (const [k, ps] of byKind(pieces)) await setFavorite(k, ps.map((p) => p.id), on); // (per kind)
          app.favId = await favoriteTagId(false);
          pieces.forEach((p) => hang.update(Object.assign({}, p, { fav: on })));
          toast(on ? t("{what} marked as favorite", { what: plural(ids.length, "item", "items") }) : t("Favorites removed"), "ok");
          return;
        }
        case "genprev":
          for (const [k, ps] of byKind(pieces)) await generatePreviews(k, ps.map((p) => p.id), { sceneIds: k === "marker" ? ps.map((p) => p.raw && p.raw.scene && p.raw.scene.id).filter(Boolean) : null }); // (per kind)
          return exitSelect();
        case "queue": {
          const q = store.get("queue", []);
          pieces.forEach((p) => q.push({ kind: p.kind, id: p.id, title: p.title, thumb: p.thumb }));
          store.set("queue", q);
          setQueueCount();
          toast(t("{what} added to the queue", { what: plural(ids.length, "item", "items") }), "ok");
          return exitSelect();
        }
        case "edit": {
          // (the Both tab edits one kind at a time)
          const g = byKind(pieces);
          if (g.size > 1) return toast(t("Edit works on one kind at a time: select only videos or only pictures."), "error");
          const k = [...g.keys()][0] || kind;
          return openEditor(k, pieces, {
            onSaved: () => refreshItems(ids, k),
          });
        }
        case "perfimg": {
          // Stash 0.32 has "Set as performer image" on the performer's Images tab – here the picture goes through the photo cutter first
          const src = ((await gql(`query($id: ID!) { findImage(id: $id) { paths { image } } }`, { id: ids[0] })).findImage || {}).paths;
          if (!src || !src.image) throw new Error(t("The picture can't be found"));
          const bmp = await createImageBitmap(await (await fetch(src.image)).blob());
          const canvas = document.createElement("canvas");
          canvas.width = bmp.width;
          canvas.height = bmp.height;
          canvas.getContext("2d").drawImage(bmp, 0, 0);
          const { openPhotoCutter } = await import("../perfcut.js");
          return openPhotoCutter({ id: opts.params.id, name: "" }, async (url) => {
            await updatePerformer({ id: opts.params.id, image: url });
            toast(t("The performer's photo is set"), "ok");
            exitSelect();
          }, { canvas, title: t("Set as performer image") });
        }
        case "delete": {
          const r = await confirmDialog({
            title: t("Delete {what}?", { what: plural(ids.length, KIND_UNIT[kind][0], KIND_UNIT[kind][1]) }),
            text: t("The items disappear from Stash. With the box ticked, the files on disk are deleted too – this can't be undone."),
            ok: t("Delete"),
            danger: true,
            checkbox: t("Also delete the files from disk"),
          });
          if (!r.ok) return;
          for (const [k, ps] of byKind(pieces)) await destroyItems(k, ps.map((p) => p.id), r.checked); // (per kind)
          hang.remove(pieces.map((p) => p.kind + ":" + p.id));
          toast(t("{what} deleted", { what: plural(ids.length, "item", "items") }), "ok");
          return exitSelect();
        }
      }
    } catch (err) {
      errorToast(err, "Action failed");
    }
  }

  // ---------- Events ----------

  host.addEventListener("click", (e) => {
    const k = e.target.closest("[data-kind]");
    if (k && k.dataset.kind !== kind) {
      kind = k.dataset.kind;
      sf = null;
      paintSfNote();
      st = readState({}, kind, defaultsOf(kind));
      renderTools();
      pushSlots();
      return apply();
    }
    const vw = e.target.closest("[data-view]");
    if (vw) {
      store.set("sceneCards", vw.dataset.view === "cards");
      store.set("sceneWall", vw.dataset.view === "wall");
      paintView();
      paintAuto();
      if (hang) hang.stopPreview();
      return hang && hang.layout();
    }
    if (e.target.closest("[data-auto]")) {
      flipPreviewMode("auto");
      paintAuto();
      return hang && hang.autoWatch();
    }
    if (e.target.closest("[data-mute]")) {
      store.set("previewSound", !store.get("previewSound", true));
      return paintMute();
    }
    if (e.target.closest("[data-sfoff]")) {
      sf = null;
      paintSfNote();
      return apply();
    }
    if (e.target.closest("[data-dir]")) {
      st.dir = st.dir === "ASC" ? "DESC" : "ASC";
      renderTools();
      return apply();
    }
    if (e.target.closest("[data-shuffle]")) {
      st.seed = ""; // a new random order, from the top
      scrollTo(0, 0);
      return apply();
    }
    if (e.target.closest("[data-filter]")) {
      filterOpen = !filterOpen;
      const y0 = scrollY;
      renderTools();
      // opened while scrolled down (the toolbar sticks, the panel's own place is far above): it
      // floats right under the toolbar instead, over the list, and the list keeps its place; Filter closes it again
      const box = $("[data-filters]");
      const bar = host.querySelector(".kb-toolbar");
      if (unfloat) unfloat();
      box.classList.remove("is-float");
      box.style.top = box.style.left = box.style.width = box.style.maxHeight = "";
      if (filterOpen && bar && box.getBoundingClientRect().top < bar.getBoundingClientRect().bottom - 1) {
        box.classList.add("is-float");
        // under the toolbar, as wide as the list, no taller than the screen; it follows the toolbar (which moves down
        // again near the top of the page, and changes height on a phone); gone with the page or when closed
        const place = () => {
          if (!box.isConnected || box.hidden || !box.classList.contains("is-float")) return unfloat && unfloat();
          const top = Math.round(bar.getBoundingClientRect().bottom + 6);
          const hr = host.getBoundingClientRect();
          Object.assign(box.style, { top: top + "px", left: Math.round(hr.left) + "px", width: Math.round(hr.width) + "px", maxHeight: Math.max(160, innerHeight - top - 12) + "px" });
        };
        const ro = window.ResizeObserver ? new ResizeObserver(() => place()) : null;
        unfloat = () => {
          removeEventListener("scroll", place);
          if (ro) ro.disconnect();
          unfloat = null;
        };
        place();
        // shown in its place for a moment, the browser kept the list in view by scrolling; floating, that goes back
        if (Math.abs(scrollY - y0) > 1) scrollTo(0, y0);
        addEventListener("scroll", place, { passive: true });
        if (ro) ro.observe(bar);
      }
      return;
    }
    if (e.target.closest("[data-clear]") || e.target.closest("[data-clearall]")) {
      Object.assign(st, { q: "", tags: [], xtags: [], perfs: [], pany: false, studios: [], xstudios: [], rating: 0, fav: false, played: "", ori: "", res: "", len: "", ia: "", tier: [], crit: "", adv: "" });
      const qi = $("[data-q]");
      if (qi) qi.value = "";
      renderTools();
      return apply();
    }
    if (e.target.closest("[data-advopen]")) {
      return openAdvFilter(kind, st.adv, (rows) => {
        st.adv = advStr(rows);
        renderFilters();
        apply();
      });
    }
    if (e.target.closest("[data-critopen]")) {
      return openCritFilter(kind, parseCrit(st.crit), (list) => {
        st.crit = critStr(list);
        const tx = $("[data-crittext]");
        if (tx) tx.textContent = list.length ? critText(list) : t("Criteria …");
        apply();
      });
    }
    const tb = e.target.closest("[data-tf] [data-tier]");
    if (tb) {
      const k2 = tb.dataset.tier;
      st.tier = st.tier.includes(k2) ? st.tier.filter((x) => x !== k2) : [...st.tier, k2];
      tb.classList.toggle("is-on", st.tier.includes(k2));
      return apply();
    }
    if (e.target.closest("[data-select]")) {
      if (hang && hang.selected.size) exitSelect();
      else if (hang && hang.pieces[0]) hang.toggle(hang.pieces[0].kind + ":" + hang.pieces[0].id);
      return;
    }
    if (e.target.closest("[data-play]")) return playAll();
    if (e.target.closest("[data-plsave]")) return savePlaylist();
  });
  host.addEventListener("change", (e) => {
    // how many previews the wall plays at once (this browser)
    if (e.target.matches && e.target.matches("[data-wallplay]")) {
      store.set("wallPlay", Number(e.target.value));
      return hang && hang.autoPlay();
    }
    const el = e.target;
    if (el.matches("[data-sort]")) {
      st.sort = el.value;
      st.dir = ["title", "path"].includes(st.sort) ? "ASC" : "DESC";
      st.seed = "";
      renderTools();
      return apply();
    }
    if (el.dataset && el.dataset.f) {
      const f = el.dataset.f;
      st[f] = el.type === "checkbox" ? el.checked : f === "rating" ? Number(el.value) : el.value;
      return apply();
    }
  });
  host.addEventListener("input", (e) => {
    if (e.target.matches("[data-rowh]")) {
      store.set("rowHeight", Number(e.target.value));
      hang && hang.setRowHeight(Number(e.target.value));
    }
    if (e.target.matches("[data-vol]")) {
      store.set("previewVolume", Number(e.target.value));
      if (Number(e.target.value) > 0) store.set("previewSound", true); // (moving the slider means "I want to hear it")
      paintMute();
    }
  });
  const qInput = $("[data-q]");
  if (qInput)
    qInput.addEventListener(
      "input",
      debounce(() => {
        st.q = qInput.value.trim();
        apply();
      }, 300)
    );

  // Play everything (or the first QUEUE_MAX results) as a queue
  async function playAll() {
    try {
      const base = opts.base ? opts.base(kind) : null;
      const sort = st.sort === "random" ? "random_" + (st.seed || seed().replace("random_", "")) : st.sort;
      await ensureTiers();
      const crit = String(st.sort).startsWith("crit:");
      const find = { q: st.q || undefined, per_page: -1, sort: crit ? "rating" : sort, direction: crit ? "DESC" : st.dir };
      let r;
      let list = null;
      if (mixed()) {
        // the Both tab plays both kinds, in the list's order
        const p = mixPager({ fetch: mixFetch({ q: st.q || undefined, sort, direction: st.dir }, { light: true }), sort: st.sort, dir: st.dir, seed: st.seed, per: QUEUE_PAGE });
        list = (await p.next(QUEUE_MAX)).map((g) => toPiece(g.kind, g.raw, app.favId));
        r = { items: list };
      } else if (lastParts) {
        // a list in parts plays in its order – the first part, then the next … (each part ordered on its own when
        // sorted by a criterion)
        const f = bf(kind, st, base);
        const rid = await restrictIds(kind, st);
        r = { items: [] };
        for (const p of lastParts) {
          if (r.items.length >= QUEUE_MAX) break;
          const got = crit ? await findItems(kind, find, partOf(f, p), rid) : await findForQueue(kind, find, partOf(f, p), rid, QUEUE_MAX - r.items.length);
          r.items.push(...(crit ? await sortByCrit(kind, st.sort.slice(5), got.items, st.dir) : got.items));
        }
        r.items = r.items.slice(0, QUEUE_MAX);
      } else {
        r = await (crit ? findItems : findForQueue)(kind, find, bf(kind, st, base), await restrictIds(kind, st));
        if (crit) r.items = (await sortByCrit(kind, st.sort.slice(5), r.items, st.dir)).slice(0, QUEUE_MAX);
      }
      if (!r.items.length) return toast(t("Nothing to play"));
      if (!list) list = r.items.map((x) => toPiece(kind, x, app.favId));
      store.set("queue", list.map((p) => ({ kind: p.kind, id: p.id, title: p.title, thumb: p.thumb })));
      store.set("queuePos", 0);
      setQueueCount();
      app.context = { kind: list[0].kind, pieces: list, index: 0, queue: true }; // (the first one's kind, for both)
      go((list[0].kind === "scene" ? "scene/" : "image/") + list[0].id);
    } catch (e) {
      errorToast(e, "Play");
    }
  }

  renderTools();
  if (opts.query.sf && opts.playlist) {
    sfPending = stashFilter(kind, opts.query.sf)
      .then((r) => {
        if (!r) return toast(t("That saved filter is gone from Stash."), "error");
        sf = r;
        // its search and sort count unless the link already says otherwise
        if (!opts.query.q && r.q) {
          st.q = r.q;
          const qi = $("[data-q]");
          if (qi) qi.value = r.q;
        }
        if (!opts.query.sort && r.sort) {
          st.sort = r.sort;
          st.dir = r.dir === "ASC" ? "ASC" : "DESC";
        }
        renderTools();
        paintSfNote();
      })
      .catch((e) => errorToast(e, "Saved filter"));
  }
  // Quick keys on the card under the mouse (like the "quick tools" plugins): E edit, T tags, M add a part (scenes), D or Delete delete
  let hoverKey = null;
  host.addEventListener("pointerover", (e) => {
    const c = e.target.closest && e.target.closest(".kb-piece[data-key]:not(.kb-xpiece)");
    hoverKey = c ? c.dataset.key : null;
  });
  host.addEventListener("pointerleave", () => (hoverKey = null));
  const onQuickKey = (e) => {
    if (!hoverKey || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target.closest && e.target.closest("input, textarea, select, [contenteditable]")) return;
    if (document.querySelector(".kb-drawer, .kb-dialog") || document.body.classList.contains("kb-noscroll")) return; // (a drawer, or the player / viewer on top)
    const k = e.key.toLowerCase();
    if (k !== "e" && k !== "t" && k !== "m" && k !== "d" && k !== "delete") return;
    const key = hoverKey;
    const piece = hang && hang.pieces.find((p) => p.kind + ":" + p.id === key);
    const pk = piece && mixed() ? piece.kind : kind; // (on the Both tab, the card's own kind)
    if (!piece || piece.kind !== pk || (k === "m" && pk !== "scene")) return;
    e.preventDefault();
    if (k === "m") {
      // "Add a part" for the scene under the mouse (time typed in, 0:00 to begin with; the tag defaults to "Highlight")
      import("../markeredit.js").then((m) => m.openMarkerEdit({ scene: piece.raw, marker: null, video: null, defaultTag: m.highlightTag, done: () => {} }));
    } else if (k === "e") openEditor(pk, [piece], { onSaved: () => refreshItems([piece.id], pk), onDeleted: () => hang.remove([key]), quick: true });
    else if (k === "t") {
      // a small tag box at the card (the bigger form is E); a card that isn't on screen any more falls back to the form
      const card = host.querySelector(`.kb-piece[data-key="${CSS.escape(key)}"]`);
      if (card) import("./quicktag.js").then((m) => m.openHoverTagBox(pk, piece, card, () => refreshItems([piece.id], pk)));
      else openQuickTags(pk, [piece], { onSaved: () => refreshItems([piece.id], pk), quick: true });
    }
    else deleteWithConfirm(pk, piece.id, () => hang.remove([key]));
  };
  document.addEventListener("keydown", onQuickKey);
  load();

  return {
    destroy() {
      document.removeEventListener("keydown", onQuickKey);
      hang && hang.destroy();
      exitSelect();
      unregister();
      slotBar.destroy();
      slotTool.destroy();
    },
    reload: load,
    get hang() {
      return hang;
    },
  };
}
