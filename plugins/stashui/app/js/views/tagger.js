// Scene tagger: the scenes that aren't organized yet, one row each – look each one up (by its fingerprint or by a
// name) in a StashDB-style box or an installed scraper, check what was found and save it. Same scraping as the
// edit form's "Fill in from the internet" (scenescrape.js); nothing is written until you press Save.

import { esc, icon, toast, errorToast, store, plural } from "../ui.js";
import { t } from "../i18n.js";
import { gql, createPerformer, createTag, updateItem, libraryChanged } from "../api.js";
import { loadSchema, loadSources, scrapedFields, linksOf, day, sourceLabel, canByName, canByFile, scrapeErr } from "./scenescrape.js";
import { studiosCache } from "./studiopicker.js";
import { createStudio } from "./studioedit.js";

const PAGE = 20;
const SCENE = `id title details date urls organized files { basename path } paths { screenshot }
  studio { id name } performers { id name } tags { id name } stash_ids { endpoint stash_id }`;
const Q = `query TaggerScenes($f: FindFilterType, $x: SceneFilterType) { findScenes(filter: $f, scene_filter: $x) { count scenes {
  ${SCENE} } } }`;
// "Look up all": the whole list (as the boxes above filter it) looked up by file in batches.
// A scene whose file matches exactly one result is saved right away when "One match – save it right away" is ticked
// (the same fields as Save, the same boxes); several results, none, or one with the box unticked go to lists to pick from.
// The run's state stays in this browser (stashui.taggerRun), so it can stop and go on later; it only runs while the page is open.
const RUN_KEY = "taggerRun";
const BATCH = 20;
const VIEWS = [["several", "Several matches"], ["one", "One match"], ["none", "Not found"], ["errors", "Failed"]];

// A search text from what the scene is called: the title, else the file name without its ending, dots and underscores as spaces
const guessOf = (s) => String(s.title || ((s.files[0] || {}).basename || "").replace(/\.[A-Za-z0-9]{2,4}$/, "")).replace(/[._]+/g, " ").replace(/\s+/g, " ").trim();

export async function render(main) {
  const opt = Object.assign({ only: true, make: true, cover: false, organize: true, auto: false, src: "" }, store.get("tagger", {}));
  const save = () => store.set("tagger", opt);
  let sch;
  let sources;
  try {
    sch = await loadSchema();
    sources = await loadSources();
  } catch (e) {
    main.innerHTML = `<div class="kb-empty"><b>${t("Scene tagger")}</b><p>${t("This Stash can't scrape scenes from here.")}</p></div>`;
    return;
  }
  const head = `<header class="kb-head"><div class="kb-head-title"><h1 class="kb-h1">${t("Scene tagger")}</h1>
    <p class="kb-sub">${t("Look scenes up on StashDB or with a scraper and fill in title, date, studio, performers and tags – check what was found, then save.")}</p></div></header>`;
  if (!sources.list.length) {
    main.innerHTML = head + `<div class="kb-empty"><b>${t("No scene scraper or StashDB set up yet.")}</b><p>${t("Add them in classic Stash → Settings → Metadata Providers.")}</p></div>`;
    return;
  }
  if (!sources.list.some((s) => s.id === opt.src)) opt.src = sources.list[0].id;

  main.innerHTML = `${head}
    <div class="kb-ptools kb-tg-tools">
      <select class="kb-field" data-src aria-label="${t("Source")}">${sources.list.map((s) => `<option value="${esc(s.id)}"${s.id === opt.src ? " selected" : ""}>${esc(sourceLabel(s))}</option>`).join("")}</select>
      <label class="kb-search">${icon("search")}<input class="kb-field" type="search" data-q placeholder="${t("Search the list")}"></label>
      <label class="kb-check"><input type="checkbox" data-o="only"${opt.only ? " checked" : ""}> ${t("Only scenes that aren't organized")}</label>
      <label class="kb-check"><input type="checkbox" data-o="make"${opt.make ? " checked" : ""}> ${t("Create studios, performers and tags that don't exist yet")}</label>
      <label class="kb-check"><input type="checkbox" data-o="cover"${opt.cover ? " checked" : ""}> ${t("Use the found picture as the cover")}</label>
      <label class="kb-check"><input type="checkbox" data-o="organize"${opt.organize ? " checked" : ""}> ${t("Mark as organized when saved")}</label>
      <label class="kb-check" title="${t("Only for “Look up this page”: a scene its file matches exactly one result for is saved right away with the ticked fields – scenes with several results or none wait for you")}"><input type="checkbox" data-o="auto"${opt.auto ? " checked" : ""}> ${t("One match – save it right away")}</label>
      <span class="kb-spacer"></span>
      <button type="button" class="kb-btn" data-all>${icon("search")}<span>${t("Look up this page")}</span></button>
      <button type="button" class="kb-btn" data-run title="${t("Look every scene of this list up by its file, in batches. One match is saved right away when that box is ticked; the rest wait in lists below.")}">${icon("search")}<span data-runlab>${t("Look up all")}</span></button>
    </div>
    <div class="kb-tg-run" data-runbox hidden></div>
    <div class="kb-tg-views" data-views hidden></div>
    <p class="kb-resultline" data-count></p>
    <div data-list><div class="kb-loading">${t("Loading …")}</div></div>
    <div class="kb-pager" data-pager></div>
    <div class="kb-tg-bulk" data-bulk hidden></div>`;
  const $ = (s) => main.querySelector(s);
  let page = 1;
  let q = "";
  let scenes = [];
  let total = 0;
  const rows = new Map(); // id → { results, hit }
  // the whole-list run
  let view = "all"; // "all" = the list itself, else one of the run's lists (VIEWS)
  let run = store.get(RUN_KEY, null);
  const runFound = new Map(); // id → results the run got (in memory; after a reload the list's rows look up again)
  let running = false;
  let stopAsked = false;
  let confirming = false;
  const saveRun = () => store.set(RUN_KEY, run);
  const SF = scrapedFields(sch);
  const srcOf = () => sources.list.find((s) => s.id === opt.src);
  const sourceInput = (s) => (s.box ? { stash_box_endpoint: s.box } : { scraper_id: s.scraper });

  async function load() {
    $("[data-list]").innerHTML = `<div class="kb-loading">${t("Loading …")}</div>`;
    paintViews();
    if (view !== "all") return loadView();
    try {
      const d = await gql(Q, { f: { q: q || undefined, page, per_page: PAGE, sort: "created_at", direction: "DESC" }, x: opt.only ? { organized: false } : {} });
      scenes = d.findScenes.scenes;
      total = d.findScenes.count;
    } catch (e) {
      $("[data-list]").innerHTML = `<div class="kb-empty"><b>${t("Couldn't load the scenes")}</b><p>${esc(e.message)}</p></div>`;
      return;
    }
    paint();
  }

  function paint() {
    $("[data-count]").textContent = total ? plural(total, "scene", "scenes") : "";
    const rl = $("[data-runlab]");
    if (rl && view === "all") rl.textContent = total ? t("Look up all {n}", { n: total.toLocaleString() }) : t("Look up all");
    $("[data-list]").innerHTML = scenes.length
      ? scenes.map(rowHtml).join("")
      : `<div class="kb-empty"><b>${view !== "all" ? t("This list is empty.") : opt.only ? t("Every scene is organized.") : t("Nothing found")}</b></div>`;
    const pages = Math.max(1, Math.ceil(total / PAGE));
    $("[data-pager]").innerHTML = pages > 1 ? `<button type="button" class="kb-btn" data-pg="-1"${page <= 1 ? " disabled" : ""}>${icon("back")}</button><span>${page} / ${pages}</span><button type="button" class="kb-btn" data-pg="1"${page >= pages ? " disabled" : ""}>${icon("fwd")}</button>` : "";
    scenes.forEach((s) => rows.get(s.id) && paintResults(s.id));
    paintBulk();
  }

  // "Save all chosen": every row of the page that has a result picked (its fields showing)
  // is saved in one go, each with its own ticked fields – instead of a Save per row
  let bulkBusy = false;
  const chosenIds = () => scenes.map((s) => String(s.id)).filter((id) => {
    const r = rows.get(id);
    return r && r.hit && r.fields && rowEl(id) && rowEl(id).querySelector("[data-save]");
  });
  function paintBulk(msg) {
    const box = $("[data-bulk]");
    if (!box) return;
    const n = chosenIds().length;
    box.hidden = !n && !msg;
    main.classList.toggle("has-tg-bulk", !box.hidden);
    if (box.hidden) return (box.innerHTML = "");
    box.innerHTML = msg
      ? `<span>${esc(msg)}</span>`
      : `<span>${esc(t("{n} with a result picked", { n: plural(n, "scene", "scenes") }))}</span><button type="button" class="kb-btn is-primary" data-bulksave${bulkBusy ? " disabled" : ""}>${icon("check")}${esc(t("Save all chosen ({n})", { n }))}</button>`;
  }
  async function saveChosen() {
    if (bulkBusy) return;
    const ids = chosenIds();
    if (!ids.length) return;
    bulkBusy = true;
    let ok = 0;
    let bad = 0;
    for (let i = 0; i < ids.length; i++) {
      paintBulk(t("Saving {a} of {b} …", { a: i + 1, b: ids.length }));
      if (await saveRow(ids[i], true)) ok++;
      else bad++;
    }
    bulkBusy = false;
    libraryChanged();
    toast(bad ? t("Saved {a}; {b} failed – they stay on the page", { a: plural(ok, "scene", "scenes"), b: bad }) : t("Saved {a}", { a: plural(ok, "scene", "scenes") }), bad ? "error" : "ok");
    if (view === "all" && !(opt.only && opt.organize) && ok) await load();
    else setTimeout(() => paintBulk(), 600);
  }

  const chips = (list, n = 4) => (list.length ? list.slice(0, n).map((x) => esc(x.name)).join(", ") + (list.length > n ? ` +${list.length - n}` : "") : "–");
  function rowHtml(s) {
    const f = s.files[0] || {};
    return `<article class="kb-tg-row" data-id="${esc(s.id)}">
      <a class="kb-tg-thumb" href="#/scene/${esc(s.id)}" title="${t("Open the scene")}">${s.paths.screenshot ? `<img alt="" loading="lazy" src="${esc(s.paths.screenshot)}">` : icon("film")}</a>
      <div class="kb-tg-main">
        <b class="kb-tg-title">${esc(s.title || f.basename || "?")}</b>
        <small class="kb-tg-path" title="${esc(f.path || "")}">${esc(f.basename || "")}</small>
        <small class="kb-tg-have">${t("Studio")}: ${esc((s.studio || {}).name || "–")} · ${t("Performers")}: ${chips(s.performers)} · ${t("Tags")}: ${chips(s.tags, 3)}${s.date ? " · " + esc(s.date) : ""}</small>
        <div class="kb-pe-scrapebar">
          <input class="kb-field" data-sq value="${esc(guessOf(s))}" placeholder="${esc(t("Title or link"))}">
          <button type="button" class="kb-btn is-primary" data-find="name">${icon("search")}${t("Search")}</button>
          <button type="button" class="kb-btn" data-find="file" title="${t("Look the file up by its fingerprint")}">${t("By file")}</button>
        </div>
        <div class="kb-tg-res" data-res></div>
      </div>
    </article>`;
  }

  const rowEl = (id) => main.querySelector(`.kb-tg-row[data-id="${CSS.escape(String(id))}"]`);
  const sceneOf = (id) => scenes.find((s) => String(s.id) === String(id));

  async function find(id, by) {
    const s = srcOf();
    const el = rowEl(id);
    if (!el) return;
    const res = el.querySelector("[data-res]");
    const text = el.querySelector("[data-sq]").value.trim();
    res.innerHTML = `<p class="kb-hint">${t("Searching …")}</p>`;
    try {
      let list;
      if (/^https?:\/\//i.test(text)) {
        const r = await gql(`query($u: String!) { scrapeSceneURL(url: $u) { ${SF} } }`, { u: text });
        if (!r.scrapeSceneURL) throw new Error(t("No scraper knows this link"));
        list = [r.scrapeSceneURL];
      } else {
        if (by === "name" && !text) throw new Error(t("Type a title first, or use “By file”."));
        if (by === "name" && !canByName(s)) throw new Error(t("This source can't search by name – it only looks up the file. Use “By file”, or choose another source."));
        if (by === "file" && !canByFile(s)) throw new Error(t("This source can't look up a file – use “Search” with a title, or choose another source."));
        const input = by === "file" ? { scene_id: id } : { query: text };
        const r = await gql(`query($s: ScraperSourceInput!, $i: ScrapeSingleSceneInput!) { scrapeSingleScene(source: $s, input: $i) { ${SF} } }`, { s: sourceInput(s), i: input });
        list = r.scrapeSingleScene || [];
      }
      rows.set(id, { results: list.slice(0, 12), hit: null, by });
    } catch (e) {
      rows.set(id, { error: scrapeErr(e), results: [] });
    }
    paintResults(id);
  }

  function paintResults(id) {
    const el = rowEl(id);
    const r = rows.get(id);
    if (!el || !r) return;
    const res = el.querySelector("[data-res]");
    if (r.error) {
      res.innerHTML = `<p class="kb-hint kb-pe-err">${esc(r.error)}</p>`;
      return paintBulk();
    }
    if (r.hit) {
      paintReview(id);
      return paintBulk();
    }
    res.innerHTML = r.results.length
      ? r.results
          .map((x, i) => {
            const sub = [(x.studio || {}).name, day(x.date), (x.performers || []).map((p) => p.name).slice(0, 3).join(", ")].filter(Boolean).join(" · ");
            return `<button type="button" class="kb-pe-hit" data-hit="${i}">${x.image && /^(data:|https?:)/.test(x.image) ? `<img alt="" src="${esc(x.image)}">` : `<span class="kb-pe-noimg">${icon("film")}</span>`}<span><b>${esc(x.title || "?")}</b>${sub ? `<small>${esc(sub)}</small>` : ""}</span></button>`;
          })
          .join("")
      : `<p class="kb-hint">${r.by === "file" ? t("Nothing found for this file. Try a title.") : t("Nothing found. Try another spelling or another source.")}</p>`;
    paintBulk();
  }

  // What would change: one checkbox per field that the hit has something new for
  function review(s, x) {
    const out = [];
    const add = (k, label, now, nu, extra = {}) => nu && String(nu) !== String(now || "") && out.push(Object.assign({ k, label, now: now || "", nu }, extra));
    add("title", t("Title"), s.title, x.title);
    add("details", t("Details"), s.details, x.details);
    add("date", t("Date"), s.date, day(x.date));
    const links = linksOf(x).filter((u) => !(s.urls || []).includes(u));
    if (links.length) out.push({ k: "urls", label: t("Links"), now: (s.urls || []).join(", "), nu: links.join(", "), links });
    if (x.studio && x.studio.name && (!s.studio || s.studio.name.toLowerCase() !== x.studio.name.toLowerCase())) out.push({ k: "studio", label: t("Studio"), now: (s.studio || {}).name || "", nu: x.studio.name });
    const have = new Set(s.performers.map((p) => String(p.id)));
    const newP = (x.performers || []).filter((p) => p.name && !(p.stored_id && have.has(String(p.stored_id))));
    if (newP.length) out.push({ k: "performers", label: t("Performers"), now: "", nu: newP.map((p) => p.name + (p.stored_id ? "" : " ✦")).join(", "), list: newP });
    const haveT = new Set(s.tags.map((tg) => String(tg.id)));
    const newT = (x.tags || []).filter((tg) => tg.name && !(tg.stored_id && haveT.has(String(tg.stored_id))));
    if (newT.length) out.push({ k: "tags", label: t("Tags"), now: "", nu: newT.map((tg) => tg.name + (tg.stored_id ? "" : " ✦")).join(", "), list: newT });
    if (x.image && /^(data:image\/|https?:)/.test(x.image)) out.push({ k: "cover", label: t("Cover"), now: "", nu: t("the found picture"), off: !opt.cover });
    return out;
  }

  function paintReview(id) {
    const el = rowEl(id);
    const r = rows.get(id);
    const s = sceneOf(id);
    const res = el.querySelector("[data-res]");
    const x = r.hit;
    const fields = review(s, x);
    r.fields = fields;
    res.innerHTML = `<div class="kb-tg-review">
      <p class="kb-tg-found"><b>${esc(x.title || "?")}</b> <button type="button" class="kb-btn is-ghost" data-back>${t("Other results")}</button></p>
      ${fields.length ? fields.map((f, i) => `<label class="kb-tg-field"><input type="checkbox" data-fld="${i}"${f.off ? "" : " checked"}><span class="kb-tg-lab">${esc(f.label)}</span><span class="kb-tg-val">${f.now ? `<s>${esc(f.now)}</s> → ` : ""}${esc(String(f.nu).slice(0, 300))}</span></label>`).join("") : `<p class="kb-hint">${t("Nothing new – every field already has a value")}</p>`}
      ${fields.some((f) => /✦/.test(String(f.nu))) ? `<p class="kb-hint">${t("✦ = doesn't exist in Stash yet")}</p>` : ""}
      <div class="kb-tg-act"><button type="button" class="kb-btn is-primary" data-save>${icon("check")}${t("Save")}</button><button type="button" class="kb-btn" data-skip>${t("Skip")}</button></div>
    </div>`;
  }

  // Takes result i as the scene's match and shows what would change. A scraper answers a search with a short hit –
  // the chosen one is fetched in full from its link.
  async function choose(id, i, hitEl) {
    const r = rows.get(id);
    let x = r.results[i];
    const s = srcOf();
    const link = linksOf(x)[0];
    if (s && !s.box && link) {
      if (hitEl) hitEl.classList.add("is-busy");
      try {
        x = (await gql(`query($u: String!) { scrapeSceneURL(url: $u) { ${SF} } }`, { u: link })).scrapeSceneURL || x;
      } catch (err) { /* the hit itself will do */ }
    }
    r.hit = x;
    paintResults(id);
  }

  // the save itself, without the page's row (the whole-list run saves scenes that aren't shown). on = the
  // ticked field keys, fields = review()'s list. Throws when Stash refuses.
  // A studio, performer or tag that doesn't exist yet is made once: the run meets the same new name in many scenes (a
  // second create would fail on the name). Also takes one that exists already under that name.
  const made = { studio: new Map(), performer: new Map(), tag: new Map() };
  const FIND = {
    performer: [`query($n: String!) { findPerformers(performer_filter: { name: { value: $n, modifier: EQUALS } }, filter: { per_page: 1 }) { performers { id } } }`, (d) => d.findPerformers.performers],
    tag: [`query($n: String!) { findTags(tag_filter: { name: { value: $n, modifier: EQUALS } }, filter: { per_page: 1 }) { tags { id } } }`, (d) => d.findTags.tags],
    studio: [`query($n: String!) { findStudios(studio_filter: { name: { value: $n, modifier: EQUALS } }, filter: { per_page: 1 }) { studios { id } } }`, (d) => d.findStudios.studios],
  };
  async function ensure(kind, name) {
    const key = String(name).toLowerCase();
    if (made[kind].has(key)) return made[kind].get(key);
    let id = null;
    try {
      id = (kind === "performer" ? await createPerformer(name) : kind === "tag" ? await createTag(name) : await createStudio(name)).id;
    } catch (e) {
      const [qq, pick] = FIND[kind];
      const hit = pick(await gql(qq, { n: name }))[0];
      if (!hit) throw e;
      id = hit.id;
    }
    made[kind].set(key, id);
    return id;
  }

  async function saveScene(s, x, on, fields, src) {
    const id = s.id;
    const input = { id };
    {
      if (on.has("title")) input.title = x.title;
      if (on.has("details")) input.details = x.details;
      if (on.has("date")) input.date = day(x.date);
      if (on.has("urls")) input.urls = [...new Set([...(s.urls || []), ...linksOf(x)])];
      if (on.has("studio")) {
        let sid = x.studio.stored_id;
        if (!sid) {
          const known = (await studiosCache()).find((st) => st.name.toLowerCase() === x.studio.name.toLowerCase() || (st.aliases || []).some((a) => a.toLowerCase() === x.studio.name.toLowerCase()));
          sid = known ? known.id : made.studio.get(x.studio.name.toLowerCase()) || (opt.make ? await ensure("studio", x.studio.name) : null);
        }
        if (sid) input.studio_id = sid;
      }
      if (on.has("performers")) {
        const ids = s.performers.map((p) => p.id);
        for (const p of fields.find((f) => f.k === "performers").list) {
          let pid = p.stored_id;
          if (!pid) pid = made.performer.get(p.name.toLowerCase()) || (opt.make ? await ensure("performer", p.name) : null);
          if (pid && !ids.includes(pid)) ids.push(pid);
        }
        input.performer_ids = ids;
      }
      if (on.has("tags")) {
        const ids = s.tags.map((tg) => tg.id);
        for (const tg of fields.find((f) => f.k === "tags").list) {
          let tid = tg.stored_id;
          if (!tid) tid = made.tag.get(tg.name.toLowerCase()) || (opt.make ? await ensure("tag", tg.name) : null);
          if (tid && !ids.includes(tid)) ids.push(tid);
        }
        input.tag_ids = ids;
      }
      if (on.has("cover")) input.cover_image = x.image;
      if (src && src.box && x.remote_site_id && sch.input.has("stash_ids")) {
        const cur = (s.stash_ids || []).filter((c) => c.endpoint !== src.box).map((c) => ({ endpoint: c.endpoint, stash_id: c.stash_id }));
        input.stash_ids = [...cur, { endpoint: src.box, stash_id: x.remote_site_id }];
      }
      if (opt.organize) input.organized = true;
      await updateItem("scene", input);
    }
  }

  async function saveRow(id, quiet) {
    const el = rowEl(id);
    const r = rows.get(id);
    const s = sceneOf(id);
    const x = r.hit;
    const btn = el.querySelector("[data-save]");
    btn.disabled = true;
    const on = new Set([...el.querySelectorAll("[data-fld]")].filter((c) => c.checked).map((c) => r.fields[Number(c.dataset.fld)].k));
    try {
      await saveScene(s, x, on, r.fields, srcOf());
      if (!quiet) {
        libraryChanged();
        toast(t("Saved"), "ok");
      }
      rows.delete(id);
      // a scene of one of the run's lists leaves that list once it is saved
      if (view !== "all") {
        dropFromView(id, el);
        return true;
      }
      if (opt.only && opt.organize) {
        el.classList.add("is-done");
        setTimeout(() => {
          el.remove();
          total = Math.max(0, total - 1);
          $("[data-count]").textContent = total ? plural(total, "scene", "scenes") : "";
          paintBulk();
        }, 500);
      } else if (!quiet) await load(); // (Save all chosen loads once at the end)
      return true;
    } catch (e) {
      btn.disabled = false;
      if (!quiet) errorToast(e, "Saving failed");
      else el.querySelector("[data-res]").insertAdjacentHTML("afterbegin", `<p class="kb-hint kb-pe-err">${esc(t("Saving failed"))}: ${esc(e.message || String(e))}</p>`);
      return false;
    }
  }

  // ─── "Look up all" ───
  const runSrc = () => run && sources.list.find((x) => x.id === run.src);
  const viewIds = () => (run && run[view]) || [];
  const fmt = (n) => Number(n || 0).toLocaleString();
  const isLimit = (e) => /"code"\s*:\s*429|\b429\b|too many requests/i.test(String((e && e.message) || e || ""));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function paintViews() {
    const box = $("[data-views]");
    if (!box) return;
    const lists = run ? VIEWS.filter(([k]) => (run[k] || []).length || view === k) : [];
    box.hidden = !lists.length;
    box.innerHTML = lists.length
      ? `<span class="kb-seg" role="tablist"><button type="button" role="tab" data-view="all"${view === "all" ? ' class="is-on"' : ""}>${t("The list")}</button>${lists
          .map(([k, l]) => `<button type="button" role="tab" data-view="${k}"${view === k ? ' class="is-on"' : ""}>${t(l)} <b>${fmt(run[k].length)}</b></button>`)
          .join("")}</span>`
      : "";
    if (!lists.length && view !== "all") view = "all";
  }

  function paintRun() {
    const box = $("[data-runbox]");
    if (!box) return;
    if (confirming) {
      const n = total;
      box.hidden = false;
      box.innerHTML = `<p><b>${t("Look up all {n}?", { n: plural(n, "scene", "scenes") })}</b></p>
        <p class="kb-hint">${esc(t("Every scene of this list ({which}) is looked up by its file on {src}, {b} at a time.", { which: opt.only ? t("scenes that aren't organized") : t("all scenes"), src: sourceLabel(srcOf()), b: BATCH }))}
        ${opt.auto ? esc(t("One match is saved right away, with the boxes above (create missing, cover, mark as organized).")) : esc(t("“One match – save it right away” is off: one match waits in a list for you too."))}
        ${esc(t("Several matches and no match go to lists to pick from. Keep this page open; it can stop and go on later."))}</p>
        <div class="kb-tg-act"><button type="button" class="kb-btn is-primary" data-runbtn="start">${t("Start")}</button><button type="button" class="kb-btn" data-runbtn="cancel">${t("Cancel")}</button></div>`;
      return;
    }
    if (!run) {
      box.hidden = true;
      box.innerHTML = "";
      return;
    }
    const n = run.ids.length;
    const pct = n ? Math.round((run.pos / n) * 100) : 100;
    const parts = [
      t("saved {n}", { n: fmt(run.saved) }),
      run.same ? t("nothing new {n}", { n: fmt(run.same) }) : "",
      t("several {n}", { n: fmt(run.several.length) }),
      run.one.length ? t("one match {n}", { n: fmt(run.one.length) }) : "",
      t("not found {n}", { n: fmt(run.none.length) }),
      run.errors.length ? t("failed {n}", { n: fmt(run.errors.length) }) : "",
    ].filter(Boolean);
    const state = running ? (run.wait ? t("Waiting – the source asked for a pause …") : t("Looking up …")) : run.pos >= n ? t("Done") : t("Stopped");
    box.hidden = false;
    box.innerHTML = `<p><b>${esc(state)}</b> ${esc(t("{a} of {b}", { a: fmt(run.pos), b: fmt(n) }))} · ${esc(parts.join(" · "))}</p>
      <div class="kb-tg-bar"><span style="width:${pct}%"></span></div>
      <div class="kb-tg-act">${running ? `<button type="button" class="kb-btn" data-runbtn="stop">${t("Stop")}</button>` : `${run.pos < n ? `<button type="button" class="kb-btn is-primary" data-runbtn="go">${t("Go on")}</button>` : ""}<button type="button" class="kb-btn" data-runbtn="clear">${t("Clear the lists")}</button>`}</div>`;
  }

  function askRun() {
    if (running) return;
    if (!canByFile(srcOf())) return toast(t("This source can't look up a file – use “Search” with a title, or choose another source."), "error");
    if (run && run.pos < run.ids.length) return runButton("go");
    confirming = true;
    paintRun();
  }

  async function runButton(what) {
    if (what === "cancel") {
      confirming = false;
      return paintRun();
    }
    if (what === "stop") {
      stopAsked = true;
      return;
    }
    if (what === "clear") {
      run = null;
      store.set(RUN_KEY, null);
      runFound.clear();
      view = "all";
      paintRun();
      return load();
    }
    if (what === "start") {
      confirming = false;
      const box = $("[data-runbox]");
      box.innerHTML = `<p class="kb-hint">${t("Loading …")}</p>`;
      try {
        const d = await gql(`query TaggerIds($f: FindFilterType, $x: SceneFilterType) { findScenes(filter: $f, scene_filter: $x) { count scenes { id } } }`, {
          f: { q: q || undefined, per_page: -1, sort: "created_at", direction: "DESC" },
          x: opt.only ? { organized: false } : {},
        });
        const ids = d.findScenes.scenes.map((x) => String(x.id));
        run = { src: opt.src, ids, pos: 0, saved: 0, same: 0, several: [], one: [], none: [], errors: [], started: Date.now() };
        saveRun();
      } catch (e) {
        errorToast(e, "Couldn't load the scenes");
        return paintRun();
      }
    }
    if (what === "start" || what === "go") return runLoop();
  }

  // Scenes by id, in that order (findScenes(ids) on a newer Stash, scene_ids on an older one, else one by one)
  let byIdsWay = "ids";
  async function scenesByIds(ids) {
    const order = (list) => {
      const m = new Map(list.map((x) => [String(x.id), x]));
      return ids.map((id) => m.get(String(id))).filter(Boolean);
    };
    if (byIdsWay === "ids") {
      try {
        return order((await gql(`query($ids: [ID!]) { findScenes(ids: $ids, filter: { per_page: -1 }) { scenes { ${SCENE} } } }`, { ids })).findScenes.scenes);
      } catch (e) {
        byIdsWay = "scene_ids";
      }
    }
    if (byIdsWay === "scene_ids") {
      try {
        return order((await gql(`query($ids: [Int!]) { findScenes(scene_ids: $ids, filter: { per_page: -1 }) { scenes { ${SCENE} } } }`, { ids: ids.map(Number) })).findScenes.scenes);
      } catch (e) {
        byIdsWay = "one";
      }
    }
    const out = [];
    for (const id of ids) {
      const d = await gql(`query($id: ID!) { findScene(id: $id) { ${SCENE} } }`, { id });
      if (d.findScene) out.push(d.findScene);
    }
    return out;
  }

  // The source's results for several scenes' files: one scrapeMultiScenes question for a StashDB-style box (one
  // fingerprint question for the whole batch), else scrapeSingleScene per scene. An Error in place of a scene's list = it failed.
  let multiOk = true;
  async function lookupMany(src, ids) {
    if (src.box && multiOk) {
      try {
        const d = await gql(`query($s: ScraperSourceInput!, $i: ScrapeMultiScenesInput!) { scrapeMultiScenes(source: $s, input: $i) { ${SF} } }`, { s: sourceInput(src), i: { scene_ids: ids } });
        const lists = d.scrapeMultiScenes || [];
        return ids.map((_, i) => lists[i] || []);
      } catch (e) {
        if (isLimit(e)) throw e;
        if (!/scrapeMultiScenes|ScrapeMultiScenesInput|Cannot query|Unknown/i.test(String(e.message || e))) throw e;
        multiOk = false; // (an older Stash: one by one)
      }
    }
    const out = [];
    for (const id of ids) {
      try {
        const r = await gql(`query($s: ScraperSourceInput!, $i: ScrapeSingleSceneInput!) { scrapeSingleScene(source: $s, input: $i) { ${SF} } }`, { s: sourceInput(src), i: { scene_id: id } });
        out.push(r.scrapeSingleScene || []);
      } catch (e) {
        if (isLimit(e)) throw e;
        out.push(e instanceof Error ? e : new Error(String(e)));
      }
    }
    return out;
  }

  const push = (k, id) => run[k].includes(id) || run[k].push(id);
  async function runLoop() {
    const src = runSrc();
    if (!src) return toast(t("The source of this run isn't set up any more."), "error");
    running = true;
    stopAsked = false;
    paintRun();
    let pauses = 0;
    while (run && run.pos < run.ids.length && !stopAsked && main.isConnected) {
      const chunk = run.ids.slice(run.pos, run.pos + BATCH);
      let scs;
      let lists;
      try {
        scs = await scenesByIds(chunk);
        lists = await lookupMany(src, scs.map((x) => String(x.id)));
      } catch (e) {
        if (isLimit(e) && pauses < 5) {
          pauses++;
          run.wait = true;
          paintRun();
          await sleep(60000);
          run.wait = false;
          continue;
        }
        errorToast(e, "Looking up failed");
        break;
      }
      pauses = 0;
      let changed = false;
      for (let i = 0; i < scs.length; i++) {
        const s = scs[i];
        const id = String(s.id);
        const got = lists[i];
        if (got instanceof Error) {
          push("errors", id);
          continue;
        }
        const results = got.slice(0, 12);
        runFound.set(id, results);
        if (!results.length) push("none", id);
        else if (results.length > 1) push("several", id);
        else if (!opt.auto) push("one", id);
        else {
          let x = results[0];
          const link = linksOf(x)[0];
          if (!src.box && link) {
            try {
              x = (await gql(`query($u: String!) { scrapeSceneURL(url: $u) { ${SF} } }`, { u: link })).scrapeSceneURL || x;
            } catch (err) { /* the hit itself will do */ }
          }
          const fields = review(s, x);
          const on = new Set(fields.filter((f) => !f.off).map((f) => f.k));
          if (!on.size) {
            run.same++;
            continue;
          }
          try {
            await saveScene(s, x, on, fields, src);
            run.saved++;
            changed = true;
          } catch (err) {
            push("errors", id);
          }
        }
      }
      run.pos += chunk.length;
      saveRun();
      if (changed) libraryChanged();
      if (main.isConnected) {
        paintRun();
        paintViews();
        if (view !== "all" && !bulkBusy) {
          // (the open list grows while the run goes on: its count and pager follow; the new scenes show on the next page / tap)
          total = viewIds().length;
          $("[data-count]").textContent = total ? plural(total, "scene", "scenes") : "";
          const pages = Math.max(1, Math.ceil(total / PAGE));
          $("[data-pager]").innerHTML = pages > 1 ? `<button type="button" class="kb-btn" data-pg="-1"${page <= 1 ? " disabled" : ""}>${icon("back")}</button><span>${page} / ${pages}</span><button type="button" class="kb-btn" data-pg="1"${page >= pages ? " disabled" : ""}>${icon("fwd")}</button>` : "";
        }
      }
    }
    running = false;
    if (!main.isConnected) return;
    paintRun();
    paintViews();
    if (run && run.pos >= run.ids.length) {
      toast(t("Look up all: done – saved {a}, {b} to pick from", { a: fmt(run.saved), b: fmt(run.several.length + run.one.length + run.none.length) }), "ok");
      if (view === "all") load();
    }
  }

  // One of the run's lists, a page at a time; its rows show what the run found (or look up again after a reload)
  async function loadView() {
    const ids = viewIds();
    total = ids.length;
    const pages = Math.max(1, Math.ceil(total / PAGE));
    if (page > pages) page = pages;
    try {
      scenes = await scenesByIds(ids.slice((page - 1) * PAGE, page * PAGE));
    } catch (e) {
      $("[data-list]").innerHTML = `<div class="kb-empty"><b>${t("Couldn't load the scenes")}</b><p>${esc(e.message)}</p></div>`;
      return;
    }
    for (const s of scenes) {
      const id = String(s.id);
      if (!rows.has(id) && runFound.has(id) && view !== "none") rows.set(id, { results: runFound.get(id), hit: null, by: "file" });
    }
    paint();
    if (view === "several" || view === "one") {
      for (const s of scenes) {
        const id = String(s.id);
        if (!rows.has(id) && rowEl(id)) await find(id, "file");
      }
    }
  }

  function dropFromView(id, el) {
    if (run && run[view]) {
      run[view] = run[view].filter((x) => x !== String(id));
      saveRun();
    }
    el.classList.add("is-done");
    setTimeout(() => {
      el.remove();
      total = Math.max(0, total - 1);
      $("[data-count]").textContent = total ? plural(total, "scene", "scenes") : "";
      paintViews();
      paintBulk();
    }, 500);
  }

  main.addEventListener("click", async (e) => {
    const row = e.target.closest(".kb-tg-row");
    const id = row && row.dataset.id;
    const fd = e.target.closest("[data-find]");
    if (fd && id) return find(id, fd.dataset.find);
    const hit = e.target.closest("[data-hit]");
    if (hit && id) return choose(id, Number(hit.dataset.hit), hit);
    if (e.target.closest("[data-back]") && id) {
      rows.get(id).hit = null;
      return paintResults(id);
    }
    if (e.target.closest("[data-bulksave]")) return saveChosen();
    if (e.target.closest("[data-skip]") && id) {
      rows.delete(id);
      if (view !== "all") return dropFromView(id, row); // (Skip takes it off the run's list)
      row.querySelector("[data-res]").innerHTML = "";
      return paintBulk();
    }
    // the whole-list run and its lists
    if (e.target.closest("[data-run]")) return askRun();
    const rb = e.target.closest("[data-runbtn]");
    if (rb) return runButton(rb.dataset.runbtn);
    const vw = e.target.closest("[data-view]");
    if (vw) {
      view = vw.dataset.view;
      page = 1;
      rows.clear();
      window.scrollTo({ top: 0 });
      return load();
    }
    if (e.target.closest("[data-save]") && id) return saveRow(id);
    const pg = e.target.closest("[data-pg]");
    if (pg) {
      page = Math.max(1, page + Number(pg.dataset.pg));
      rows.clear();
      window.scrollTo({ top: 0 });
      return load();
    }
    if (e.target.closest("[data-all]")) {
      const b = e.target.closest("[data-all]");
      if (!canByFile(srcOf())) return toast(t("This source can't look up a file – use “Search” with a title, or choose another source."), "error");
      b.disabled = true;
      let auto = 0;
      for (const s of scenes) {
        if (!rowEl(s.id) || rows.has(s.id)) continue;
        const id = String(s.id);
        await find(id, "file");
        // "One match – save it right away": the file's fingerprints found exactly one scene, so it is taken as is
        const r = rows.get(id);
        if (opt.auto && r && !r.error && r.results.length === 1) {
          await choose(id, 0);
          if (r.fields && r.fields.length && (await saveRow(id))) auto++;
        }
      }
      b.disabled = false;
      if (opt.auto) toast(auto ? t("Saved right away: {n}", { n: plural(auto, "scene", "scenes") }) : t("No scene had exactly one match"), auto ? "ok" : "");
    }
  });
  main.addEventListener("change", (e) => {
    const o = e.target.dataset && e.target.dataset.o;
    if (o) {
      opt[o] = e.target.checked;
      save();
      if (o === "only") {
        page = 1;
        rows.clear();
        view = "all"; // load();
      }
      if (confirming) paintRun(); // (the confirm text follows the boxes)
    }
    if (e.target.matches("[data-src]")) {
      opt.src = e.target.value;
      save();
      rows.clear();
      scenes.forEach((s) => {
        const el = rowEl(s.id);
        if (el) el.querySelector("[data-res]").innerHTML = "";
      });
    }
  });
  let timer = 0;
  $("[data-q]").addEventListener("input", (e) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      q = e.target.value.trim();
      page = 1;
      rows.clear();
      view = "all"; // load();
    }, 300);
  });
  main.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.matches("[data-sq]")) {
      e.preventDefault();
      find(e.target.closest(".kb-tg-row").dataset.id, "name");
    }
  });
  paintRun(); // a run from before (stopped, or done with lists left)
  load();
}
