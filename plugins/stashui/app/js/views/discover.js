// Discover: search a stash-box (StashDB …) for scenes – not only what the library has. The results are cards like the local scenes
// (cover, title, studio, date, performers, length); the ones the library already has say so and open the local scene, the others
// open the stash-box page. Asked through Stash UI's backend, which uses the API key Stash has for the box (it never reaches the page).

import { esc, icon, fmtDuration, fmtDate, errorToast, store, debounce } from "../ui.js";
import { t } from "../i18n.js";
import { gql } from "../api.js";
import { runBackend } from "../interactive.js";
import { boxBase, localBoxIds, lazyCovers, localPerformers, sceneHasMine, daysAgo, openBoxScene, reopenBoxScene } from "./perfstats.js";

const SORTS = [
  ["DATE", "Newest first"],
  ["TRENDING", "Trending"],
  ["POPULARITY", "Most popular"], // StashDB's POPULARITY (users who matched the scene, all time)
  ["TITLE", "Title A–Z"],
  ["CREATED_AT", "Recently added"],
];
const PER_PAGE = 40;
const norm = (s) => String(s || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

// Discover has two sides: the overview (the page of the plugin stashDiscover by ufousox007, see ssdpage.js) and the search of a stash-box
export async function render(main) {
  let view = store.get("discoverView", "overview") === "search" ? "search" : "overview";
  main.innerHTML = `<div class="kb-disc-hub"><span class="kb-seg" role="tablist">${[["overview", "Overview"], ["search", "Search"]].map(([v, l]) => `<button type="button" role="tab" data-dv="${v}">${t(l)}</button>`).join("")}</span></div><div data-dvbody></div>`;
  const body = main.querySelector("[data-dvbody]");
  let stop = null;
  let run = 0;
  const show = async () => {
    const mine = ++run;
    stop && stop();
    stop = null;
    body.innerHTML = "";
    main.querySelectorAll("[data-dv]").forEach((b) => b.classList.toggle("is-on", b.dataset.dv === view));
    const host = document.createElement("div");
    body.appendChild(host);
    try {
      const off = view === "overview" ? await (await import("./ssdpage.js")).mountOverview(host) : await renderSearch(host);
      if (mine !== run) return off && off();
      stop = off || null;
    } catch (err) {
      host.innerHTML = `<p class="kb-pst-wait is-err">${esc(String(err.message || err))}</p>`;
      errorToast(err, "Discover");
    }
  };
  main.querySelectorAll("[data-dv]").forEach((b) => (b.onclick = () => view !== b.dataset.dv && ((view = b.dataset.dv), store.set("discoverView", view), show())));
  await show();
  return () => {
    run++;
    stop && stop();
  };
}

// ── tags, Released and Popularity for the search (as in the Discover tabs of performers / studios; from stashtinker, #42) ──
const RANGES = [["", "Any time"], ["7", "Past week"], ["30", "Past month"], ["365", "Past year"], ["since", "Since a date …"]];
const SEARCH_TAG = "query($t: String!, $n: Int) { searchTag(term: $t, limit: $n) { id name aliases } }";
const tkey = (s) => String(s == null ? "" : s).trim().toLowerCase();
const isoDay = (d) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
const dayBefore = (s) => {
  const d = new Date(s + "T12:00:00");
  d.setDate(d.getDate() - 1);
  return isoDay(d);
};
const validDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || "")) && !isNaN(new Date(s + "T12:00:00").getTime());
// The search's tags: chips (tap = must have ⇄ exclude, × removes, "any / all of them" like the performer picker) and a field
// that suggests the stash-box's own tags. spec = { all, tags: [{ key, name, st: "inc" | "exc", ids: { endpoint: id } }] }
function tagPicker(host, { spec, getBox, onChange }) {
  let shown = [];
  let active = -1;
  host.innerHTML = `<div class="kb-chips" data-tchips></div>
    <span class="kb-disc-tagq"><input class="kb-field" type="text" data-tq placeholder="${esc(t("Add a tag …"))}" autocomplete="off" spellcheck="false" aria-label="${esc(t("Add a tag"))}"><div class="kb-sugg" data-tsugg hidden role="listbox"></div></span>`;
  const chips = host.querySelector("[data-tchips]");
  const input = host.querySelector("[data-tq]");
  const sugg = host.querySelector("[data-tsugg]");
  const list = () => spec.tags;
  function paint() {
    const inc = list().filter((x) => x.st === "inc").length;
    chips.hidden = !list().length;
    chips.innerHTML =
      list().map((x) => `<span class="kb-chip ${x.st === "inc" ? "is-on" : "is-not"}" role="button" tabindex="0" data-tkey="${esc(x.key)}" title="${esc(x.st === "inc" ? t("Must have. Tap to exclude") : t("Excluded. Tap for must have"))}">${x.st === "inc" ? "✓" : "✕"} ${esc(x.name)}<button type="button" data-trm aria-label="${esc(t("Remove"))}">×</button></span>`).join("") +
      (inc > 1 ? `<button type="button" class="kb-chip kb-pmode" data-tmode title="${esc(t("Click to switch"))}">${spec.all ? t("all of them") : t("any of them")}</button>` : "") +
      (list().length ? `<button type="button" class="kb-chip" data-tclear>${esc(t("Clear tags"))}</button>` : "");
  }
  function changed() {
    paint();
    onChange();
  }
  chips.addEventListener("click", (e) => {
    const chip = e.target.closest("[data-tkey]");
    if (e.target.closest("[data-tmode]")) return ((spec.all = !spec.all), changed());
    if (e.target.closest("[data-tclear]")) return ((spec.tags = []), changed());
    if (!chip) return;
    const i = list().findIndex((x) => x.key === chip.dataset.tkey);
    if (i < 0) return;
    if (e.target.closest("[data-trm]")) spec.tags.splice(i, 1);
    else spec.tags[i].st = spec.tags[i].st === "inc" ? "exc" : "inc";
    changed();
  });
  chips.addEventListener("keydown", (e) => {
    if ((e.key === "Enter" || e.key === " ") && e.target.matches("[data-tkey]")) (e.preventDefault(), e.target.click());
  });
  let seq = 0;
  async function suggest() {
    const q = input.value.trim();
    const my = ++seq;
    const box = getBox();
    if (q.length < 2 || !box) return ((sugg.hidden = true), (shown = []));
    const r = await runBackend({ mode: "box_gql", endpoint: box.endpoint, query: SEARCH_TAG, variables: { t: q, n: 10 } }).catch(() => null);
    if (my !== seq) return;
    const have = new Set(list().map((x) => x.key));
    shown = ((r && r.data && r.data.searchTag) || []).filter((x) => x && x.name && !have.has(tkey(x.name)));
    active = shown.length ? 0 : -1;
    sugg.innerHTML = shown.length
      ? `<div class="kb-sugg-h">${esc(t("Tags on {name}", { name: box.name || "StashDB" }))}</div>` +
        shown.map((x, i) => `<button type="button" role="option" data-tadd="${i}"${i === active ? ' class="is-active"' : ""}>${esc(x.name)}${(x.aliases || []).length ? ` <small>${esc(x.aliases.slice(0, 3).join(", "))}</small>` : ""}</button>`).join("")
      : `<div class="kb-sugg-h">${esc(r ? t("No tag found") : t("Couldn't ask the stash-box"))}</div>`;
    sugg.hidden = false;
  }
  const later = debounce(suggest, 300);
  function add(x) {
    const box = getBox();
    spec.tags.push({ key: tkey(x.name), name: x.name, st: "inc", ids: box ? { [box.endpoint]: String(x.id) } : {} });
    input.value = "";
    sugg.hidden = true;
    shown = [];
    changed();
    input.focus();
  }
  input.addEventListener("input", later);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && shown[active]) (e.preventDefault(), add(shown[active]));
    else if (e.key === "Escape") sugg.hidden = true;
    else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && shown.length) {
      e.preventDefault();
      active = (active + (e.key === "ArrowDown" ? 1 : shown.length - 1)) % shown.length;
      sugg.querySelectorAll("[data-tadd]").forEach((b, i) => b.classList.toggle("is-active", i === active));
    }
  });
  sugg.addEventListener("mousedown", (e) => e.preventDefault());
  sugg.addEventListener("click", (e) => {
    const b = e.target.closest("[data-tadd]");
    if (b && shown[+b.dataset.tadd]) add(shown[+b.dataset.tadd]);
  });
  input.addEventListener("blur", () => setTimeout(() => (sugg.hidden = true), 150));
  paint();
}

async function renderSearch(main) {
  const opt = Object.assign({ sort: "DATE", show: "all", q: "", days: 0, perf: "all", range: "", since: "", tags: null }, store.get("discover", {}));
  opt.days = Math.max(0, parseInt(opt.days, 10) || 0);
  // Released ("since" = from a day on) and StashDB tags
  if (opt.range !== "since" || !validDay(opt.since)) opt.range = "";
  if (!opt.tags || !Array.isArray(opt.tags.tags)) opt.tags = { all: false, tags: [] };
  opt.tags.tags = opt.tags.tags.filter((x) => x && x.key && x.name && (x.st === "inc" || x.st === "exc"));
  if (opt.perf !== "mine" && opt.perf !== "women") opt.perf = "all";
  if (!SORTS.some((s) => s[0] === opt.sort)) opt.sort = "DATE";
  const save = () => store.set("discover", opt);

  main.innerHTML = `
    <header class="kb-head">
      <div class="kb-head-title">
        <h1 class="kb-h1">${t("Discover")}</h1>
        <p class="kb-sub" data-sub>${t("Loading …")}</p>
      </div>
      <div class="kb-head-tools">
        <select class="kb-field" data-box aria-label="${t("Stash-box")}" hidden></select>
        <label class="kb-search">${icon("search")}<input class="kb-field" type="search" data-q value="${esc(opt.q)}" placeholder="${t("Search title, performer, studio …")}"></label>
        <select class="kb-field" data-sort aria-label="${t("Sort order")}">${SORTS.map(([v, l]) => `<option value="${v}"${v === opt.sort ? " selected" : ""}>${t(l)}</option>`).join("")}</select>
        <select class="kb-field" data-show aria-label="${t("Show")}">${[["all", "All"], ["missing", "Only what's not in your library"], ["have", "Only what's in your library"]].map(([v, l]) => `<option value="${v}"${v === opt.show ? " selected" : ""}>${t(l)}</option>`).join("")}</select>
        <select class="kb-field" data-perf aria-label="${t("Performers")}">${[["all", "Any performers"], ["mine", "Performers from my library"], ["women", "Women from my library"]].map(([v, l]) => `<option value="${v}"${v === opt.perf ? " selected" : ""}>${t(l)}</option>`).join("")}</select>
        <select class="kb-field" data-range aria-label="${t("Released")}" title="${esc(t("Released"))}">${(RANGES.some(([v]) => v === String(opt.days)) || !opt.days ? RANGES : RANGES.concat([[String(opt.days), t("Last {n} days", { n: opt.days })]])).map(([v, l]) => `<option value="${v}"${(opt.range === "since" ? v === "since" : v === String(opt.days || "")) ? " selected" : ""}>${t(l)}</option>`).join("")}</select>
        <input type="date" class="kb-field kb-disc-since" data-since value="${esc(opt.since)}" max="${isoDay(new Date())}" aria-label="${t("From this day on")}"${opt.range === "since" ? "" : " hidden"}>
      </div>
    </header>
    <div class="kb-disc-tagrow" data-tagrow></div>
    <div class="kb-disc-presets" data-presets></div>
    <div class="kb-disc-grid" data-grid></div>
    <div class="kb-perf-more" data-more></div>`;
  const $ = (s) => main.querySelector(s);
  const sub = $("[data-sub]");
  const grid = $("[data-grid]");
  const boxSel = $("[data-box]");

  let boxes;
  try {
    const d = await gql(`query { configuration { general { stashBoxes { endpoint name } } } }`);
    boxes = (d.configuration.general.stashBoxes || []).filter((b) => b.endpoint);
  } catch (err) {
    sub.textContent = "";
    grid.innerHTML = `<p class="kb-pst-wait is-err">${esc(String(err.message || err))}</p>`;
    return;
  }
  if (!boxes.length) {
    sub.textContent = "";
    grid.innerHTML = `<div class="kb-empty"><b>${t("No stash-box is set up in Stash yet")}</b><p>${t("Add StashDB (or another stash-box) under Settings → Metadata Providers in classic Stash – then you can search it here.")}</p><p><a class="kb-btn" href="#/extern/classic-settings">${t("Open in classic Stash")}</a></p></div>`;
    return;
  }
  const want = store.get("discoverBox", "");
  let box = boxes.find((b) => b.endpoint === want) || boxes[0];
  if (boxes.length > 1) {
    boxSel.hidden = false;
    boxSel.innerHTML = boxes.map((b) => `<option value="${esc(b.endpoint)}"${b.endpoint === box.endpoint ? " selected" : ""}>${esc(b.name || b.endpoint)}</option>`).join("");
  }

  let gen = 0; // a newer search makes older answers obsolete
  let page = 0;
  let total = 0;
  let loaded = 0;
  let busy = false;
  let done = false;
  let have = new Map();
  let mineIdx = null; // the library's performers (for "Performers from my library")
  // tag ids per box (name key -> id, "" = this box has no such tag) and the current search's tag criterion
  const tagIds = new Map();
  let tagQ = { ids: [], mod: "", exc: [], inc: [] };
  async function tagIdsFor(endpoint, tags) {
    let m = tagIds.get(endpoint);
    if (!m) tagIds.set(endpoint, (m = new Map()));
    tags.forEach((x) => x.ids && x.ids[endpoint] && m.set(x.key, String(x.ids[endpoint])));
    await Promise.all(tags.filter((x) => !m.has(x.key)).map(async (x) => {
      const r = await runBackend({ mode: "box_gql", endpoint, query: SEARCH_TAG, variables: { t: x.name, n: 10 } });
      if (r && r.kind) throw new Error(`${box.name || endpoint}: ${r.message || r.kind}`);
      const hit = ((r && r.data && r.data.searchTag) || []).find((g) => tkey(g.name) === x.key || (g.aliases || []).some((a) => tkey(a) === x.key));
      m.set(x.key, hit ? String(hit.id) : "");
    }));
    return m;
  }
  const fromDay = () => (opt.range === "since" && validDay(opt.since) ? opt.since : opt.days ? daysAgo(opt.days) : "");
  const byId = new Map(); // box scene id → scene (the window opens from a card)
  const seen = new Set();
  const mine = () => `${box.name || box.endpoint}`;

  const card = (x) => {
    const local = have.get(x.id) || "";
    const sub2 = [x.studio, x.performers.filter(Boolean).slice(0, 3).join(", "), x.duration ? fmtDuration(x.duration) : ""].filter(Boolean).join(" · ");
    const href = local ? `#/scene/${local}` : `${boxBase(box.endpoint)}/scenes/${encodeURIComponent(x.id)}`;
    return `<a class="kb-disc-card${local ? " is-have" : ""}" href="${esc(href)}"${local ? "" : ' target="_blank" rel="noopener noreferrer"'} data-id="${esc(x.id)}">
      <span class="kb-disc-cover">${x.image ? `<img alt="" data-cover="${esc(x.image)}">` : ""}<i class="kb-disc-badge">${local ? t("In your library") : t("Missing")}</i></span>
      <span class="kb-disc-body"><b>${esc(x.title || x.id)}</b>${sub2 ? `<small>${esc(sub2)}</small>` : ""}<small class="kb-disc-date">${x.date ? esc(fmtDate(x.date)) : "–"}</small></span></a>`;
  };

  const status = () => {
    sub.textContent = total ? t("{name}: {n} scenes found", { name: mine(), n: total }) : "";
  };

  async function more() {
    if (busy || done) return;
    busy = true;
    const run = gen;
    const mark = $("[data-more]");
    mark.innerHTML = `<span class="kb-hint">${t("Asking {name} …", { name: mine() })}</span>`;
    try {
      const r = await runBackend({ mode: "box_scenes", endpoint: box.endpoint, text: opt.q.trim(), sort: opt.sort, direction: opt.sort === "TITLE" ? "ASC" : "DESC", page: page + 1, per_page: PER_PAGE, browse: 1, since: fromDay() ? dayBefore(fromDay()) : "", performers_in: opt.perf !== "all" && mineIdx ? [...(opt.perf === "women" ? mineIdx.women : mineIdx.ids).keys()] : [], tags_in: tagQ.ids, tags_mod: tagQ.mod });
      if (run !== gen) return;
      page++;
      total = r.count || 0;
      const list = (r.scenes || []).filter((x) => !seen.has(x.id));
      list.forEach((x) => (seen.add(x.id), byId.set(x.id, x)));
      loaded += (r.scenes || []).length;
      done = !(r.scenes || []).length || loaded >= total;
      // the window of days is also checked here (a box without a date criterion sends everything); newest first: once a page reaches back past it, the rest is older
      const from = fromDay();
      if (from && opt.sort === "DATE") {
        const ds = (r.scenes || []).map((x) => x.date).filter(Boolean);
        if (ds.length && ds.reduce((a, b) => (a < b ? a : b)) < from) done = true;
      }
      // excluded tags (with must-have tags only those go to the box) and, if the box couldn't take tags, all of them
      const tagsOk = (x) => {
        const hv = new Set((x.tags || []).map(tkey));
        if (tagQ.exc.some((k) => hv.has(k))) return false;
        if (!r.client_tags || !tagQ.inc.length) return true;
        return opt.tags.all ? tagQ.inc.every((k) => hv.has(k)) : tagQ.inc.some((k) => hv.has(k));
      };
      const shown = list.filter((x) => (opt.show === "missing" ? !have.has(x.id) : opt.show === "have" ? have.has(x.id) : true) && (!from || (x.date && x.date >= from)) && (opt.perf === "all" || sceneHasMine(mineIdx, x, opt.perf === "women")) && tagsOk(x));
      grid.insertAdjacentHTML("beforeend", shown.map(card).join(""));
      status();
      lazyCovers(grid, box.endpoint, null);
      if (!grid.children.length && done) {
        // say why: the box sent nothing although it counts scenes (some boxes only answer to a search word), or "Show" hides them all
        const filtered = opt.show !== "all" || fromDay() || opt.perf !== "all" || opt.tags.tags.length;
        const why = !(r.scenes || []).length && total && !filtered ? t("{name} says it has {n} scenes but sent none. Try a search word – some stash-boxes can't be browsed without one.", { name: mine(), n: total }) : list.length && opt.show !== "all" && !fromDay() && opt.perf === "all" && !opt.tags.tags.length ? t("{n} scenes found, but none matches “Show”. Set Show to All.", { n: list.length }) : filtered ? t("Nothing matches your filters (Show, Performers, Released, Tags).") : t("Nothing found.");
        grid.innerHTML = `<p class="kb-pst-wait">${esc(why)}</p>${r.debug ? `<p class="kb-pst-wait"><small>${t("What the box answered:")} <code>${esc(r.debug)}</code></small></p>` : ""}`;
      }
    } catch (err) {
      if (run !== gen) return;
      done = true;
      mark.innerHTML = "";
      if (!grid.children.length) grid.innerHTML = `<p class="kb-pst-wait is-err">${esc(String(err.message || err).replace(/^\[Stash UI\]\s*/, ""))}</p>`;
      errorToast(err, "Discover");
    } finally {
      if (run === gen) {
        busy = false;
        mark.innerHTML = done ? "" : `<button type="button" class="kb-btn is-ghost" data-loadmore>${t("Load more")}</button>`;
        // a tall screen: keep asking while the end of the list is in view
        if (!done && mark.getBoundingClientRect().top < innerHeight + 200 && document.contains(mark)) setTimeout(() => run === gen && more(), 50);
      }
    }
  }

  async function start() {
    gen++;
    page = 0;
    total = 0;
    loaded = 0;
    done = false;
    // no page while the search is being set up (library ids, performers, tag ids): the scroll watcher
    // would otherwise ask the box with the previous search's settings, and this search's first page would be skipped
    busy = true;
    seen.clear();
    byId.clear();
    grid.innerHTML = "";
    $("[data-more]").innerHTML = "";
    sub.textContent = t("Loading …");
    const run = gen;
    try {
      have = await localBoxIds(box.endpoint);
    } catch (e) {
      have = new Map();
    }
    if (run !== gen) return;
    if (opt.perf !== "all" || !mineIdx) {
      try {
        mineIdx = await localPerformers(box.endpoint, true);
      } catch (e) {
        mineIdx = null;
      }
      if (run !== gen) return;
    }
    // the tags as this box's ids. Must-have tags go to the box (any / all), excluded ones are filtered here;
    // excluded ones alone go to the box as EXCLUDES. A must-have tag the box doesn't have: nothing can match, say so.
    tagQ = { ids: [], mod: "", exc: [], inc: [] };
    const tl = opt.tags.tags;
    if (tl.length) {
      let m;
      try {
        m = await tagIdsFor(box.endpoint, tl);
      } catch (err) {
        if (run !== gen) return;
        sub.textContent = "";
        grid.innerHTML = `<p class="kb-pst-wait is-err">${esc(String(err.message || err).replace(/^\[Stash UI\]\s*/, ""))}</p>`;
        return;
      }
      if (run !== gen) return;
      const inc = tl.filter((x) => x.st === "inc");
      const exc = tl.filter((x) => x.st === "exc");
      tagQ.inc = inc.map((x) => x.key);
      tagQ.exc = exc.map((x) => x.key);
      const lacking = inc.filter((x) => !m.get(x.key)).map((x) => x.name);
      if (inc.length && (lacking.length === inc.length || (opt.tags.all && lacking.length))) {
        sub.textContent = "";
        grid.innerHTML = `<p class="kb-pst-wait">${esc(t("{name} has no tag “{tag}”, so nothing can match.", { name: mine(), tag: lacking[0] }))}</p>`;
        return;
      }
      if (inc.length) {
        tagQ.ids = inc.map((x) => m.get(x.key)).filter(Boolean);
        tagQ.mod = opt.tags.all && tagQ.ids.length > 1 ? "INCLUDES_ALL" : "INCLUDES";
      } else {
        tagQ.ids = exc.map((x) => m.get(x.key)).filter(Boolean);
        tagQ.mod = tagQ.ids.length ? "EXCLUDES" : "";
      }
    }
    if (opt.perf !== "all" && mineIdx && !(opt.perf === "women" ? mineIdx.women : mineIdx.ids).size) {
      // nobody in the library is linked to this stash-box: asking for "their" scenes would page through the whole box
      sub.textContent = "";
      grid.innerHTML = `<p class="kb-pst-wait">${opt.perf === "women" && mineIdx.ids.size ? t("None of the women in your library is linked to this stash-box yet (their gender has to be set on the performer).") : t("None of your performers is linked to this stash-box yet. Open a performer → Edit → “Fill in from the internet” to link one.")}</p>`;
      return;
    }
    busy = false;
    more();
  }

  const onQ = debounce(() => {
    opt.q = $("[data-q]").value;
    save();
    start();
  }, 450);
  $("[data-q]").addEventListener("input", onQ);
  $("[data-q]").addEventListener("keydown", (e) => e.key === "Enter" && (e.preventDefault(), (opt.q = e.target.value), save(), start()));
  $("[data-sort]").onchange = (e) => ((opt.sort = e.target.value), save(), start());
  $("[data-show]").onchange = (e) => ((opt.show = e.target.value), save(), start());
  $("[data-perf]").onchange = (e) => ((opt.perf = e.target.value), save(), start());
  // Released (a preset, or from a day on) and the tag row
  const sinceIn = $("[data-since]");
  $("[data-range]").onchange = (e) => {
    if (e.target.value === "since") {
      opt.range = "since";
      if (!validDay(opt.since)) opt.since = daysAgo(30);
      sinceIn.value = opt.since;
      sinceIn.hidden = false;
    } else {
      opt.range = "";
      opt.days = Math.max(0, parseInt(e.target.value, 10) || 0);
      sinceIn.hidden = true;
    }
    save();
    start();
  };
  sinceIn.onchange = () => {
    if (!validDay(sinceIn.value) || sinceIn.value === opt.since) return;
    opt.since = sinceIn.value;
    save();
    start();
  };
  tagPicker($("[data-tagrow]"), { spec: opt.tags, getBox: () => box, onChange: () => (save(), start()) });

  // saved searches. A chip per saved set (tap = apply it, × = delete); "Save these filters" names the current one.
  const PKEYS = ["q", "sort", "show", "perf", "days", "range", "since", "tags"];
  const presets = () => (store.get("discoverPresets", []) || []).filter((x) => x && x.name && x.opt);
  const presetRow = $("[data-presets]");
  let naming = false;
  const paintRange = () => {
    const sel = $("[data-range]");
    const list = RANGES.some(([v]) => v === String(opt.days)) || !opt.days ? RANGES : RANGES.concat([[String(opt.days), t("Last {n} days", { n: opt.days })]]);
    sel.innerHTML = list.map(([v, l]) => `<option value="${v}">${t(l)}</option>`).join("");
    sel.value = opt.range === "since" ? "since" : String(opt.days || "");
    sinceIn.value = opt.since || "";
    sinceIn.hidden = opt.range !== "since";
  };
  function paintPresets() {
    const ps = presets();
    presetRow.innerHTML = (ps.length ? `<span class="kb-disc-presets-l">${esc(t("Saved:"))}</span>` : "") +
      ps.map((x, i) => `<span class="kb-chip" role="button" tabindex="0" data-pi="${i}" title="${esc(t("Apply these filters"))}">${esc(x.name)}<button type="button" data-pdel="${i}" aria-label="${esc(t("Delete"))}">×</button></span>`).join("") +
      (naming
        ? `<input class="kb-field" data-pname maxlength="40" placeholder="${esc(t("Name"))}" aria-label="${esc(t("Name of the saved search"))}"><button type="button" class="kb-chip is-on" data-psave>${esc(t("Save"))}</button><button type="button" class="kb-chip" data-pcancel>${esc(t("Cancel"))}</button>`
        : `<button type="button" class="kb-chip" data-pnew>${esc(t("+ Save these filters"))}</button>`);
    if (naming) presetRow.querySelector("[data-pname]").focus();
  }
  function savePreset() {
    const name = String(presetRow.querySelector("[data-pname]").value || "").trim().slice(0, 40);
    if (!name) return presetRow.querySelector("[data-pname]").focus();
    const snap = JSON.parse(JSON.stringify(PKEYS.reduce((o, k) => ((o[k] = opt[k]), o), {})));
    const ps = presets().filter((x) => x.name !== name);
    ps.push({ name, opt: snap });
    store.set("discoverPresets", ps.slice(-20));
    naming = false;
    paintPresets();
  }
  function applyPreset(x) {
    const o = JSON.parse(JSON.stringify(x.opt || {}));
    opt.q = String(o.q || "");
    opt.sort = SORTS.some(([v]) => v === o.sort) ? o.sort : "DATE";
    opt.show = ["all", "missing", "have"].includes(o.show) ? o.show : "all";
    opt.perf = ["all", "mine", "women"].includes(o.perf) ? o.perf : "all";
    opt.days = Math.max(0, parseInt(o.days, 10) || 0);
    opt.range = o.range === "since" && validDay(o.since) ? "since" : "";
    opt.since = validDay(o.since) ? o.since : "";
    opt.tags = o.tags && Array.isArray(o.tags.tags) ? { all: !!o.tags.all, tags: o.tags.tags.filter((g) => g && g.key && g.name && (g.st === "inc" || g.st === "exc")) } : { all: false, tags: [] };
    $("[data-q]").value = opt.q;
    $("[data-sort]").value = opt.sort;
    $("[data-show]").value = opt.show;
    $("[data-perf]").value = opt.perf;
    paintRange();
    tagPicker($("[data-tagrow]"), { spec: opt.tags, getBox: () => box, onChange: () => (save(), start()) });
    save();
    start();
  }
  presetRow.addEventListener("click", (e) => {
    const del = e.target.closest("[data-pdel]");
    if (del) {
      const ps = presets();
      ps.splice(+del.dataset.pdel, 1);
      store.set("discoverPresets", ps);
      return paintPresets();
    }
    if (e.target.closest("[data-pnew]")) return ((naming = true), paintPresets());
    if (e.target.closest("[data-pcancel]")) return ((naming = false), paintPresets());
    if (e.target.closest("[data-psave]")) return savePreset();
    const chip = e.target.closest("[data-pi]");
    if (chip && presets()[+chip.dataset.pi]) applyPreset(presets()[+chip.dataset.pi]);
  });
  presetRow.addEventListener("keydown", (e) => {
    if (e.target.matches("[data-pname]") && e.key === "Enter") (e.preventDefault(), savePreset());
    else if (e.target.matches("[data-pname]") && e.key === "Escape") ((naming = false), paintPresets());
    else if (e.target.matches("[data-pi]") && (e.key === "Enter" || e.key === " ")) (e.preventDefault(), e.target.click());
  });
  paintPresets();
  boxSel.onchange = () => {
    box = boxes.find((b) => b.endpoint === boxSel.value) || box;
    store.set("discoverBox", box.endpoint);
    start();
  };
  main.addEventListener("click", (e) => e.target.closest("[data-loadmore]") && more());
  // a scene the library lacks opens in a window (bigger cover, details, performers) – the library's own ones go straight to the local scene
  grid.addEventListener("click", (e) => {
    const a = e.target.closest("a.kb-disc-card:not(.is-have)");
    const x = a && byId.get(a.dataset.id);
    if (!x || e.button || e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    openBoxScene(x, { endpoint: box.endpoint, name: box.name });
  });
  if (window.IntersectionObserver) {
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && more(), { rootMargin: "400px" });
    io.observe($("[data-more]"));
  }
  start();
  // Back from a page that a scene's window opened (search the library, a performer) lands here
  // with that scene: its window opens again
  reopenBoxScene();
}
