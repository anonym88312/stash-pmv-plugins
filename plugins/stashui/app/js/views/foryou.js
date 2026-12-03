// For you, the whole list on a page of its own (in the menu, and "See all" on the home page's
// For you section). The tags you watched most (how many: the slider, 3 to begin with; over the last 7, 30 or 90 days
// or all time) pick the scenes with any (or all) of them: first the ones you never watched, then the ones you haven't
// played for two weeks, each part in the list's order (Random to begin with; Shuffle makes a new one). The usual list:
// Tiles / Cards / Wall, the filters, more as you scroll. The tags it picked and the order stay in the address, so Back
// and a reload show the same list; the choices are kept in this browser.

import { esc, store, errorToast, fmtNum } from "../ui.js";
import { t } from "../i18n.js";
import { gql } from "../api.js";
import { app, setQuery, parseHash } from "../main.js";
import { mediaBrowser } from "./media.js";

export const FY_DAYS = [7, 30, 90, 0]; // History: 0 = all time
const FY_MAX = 10; // the slider's end
const OLD_DAYS = 14; // after the unwatched ones: the scenes not played for this long

// The tags you watched most: the plays in the last `days` days (0 = all time) of the scenes that carry them; the
// favorite tag doesn't count. (The home page's For you section: 7 days, the top 3.)
export async function topTags(days, n) {
  const since = days ? Date.now() - days * 864e5 : 0;
  const d = await gql(`query($f: FindFilterType, $s: SceneFilterType) { findScenes(filter: $f, scene_filter: $s) { scenes { play_count play_history tags { id name } } } }`, {
    f: { per_page: -1 },
    s: days ? { last_played_at: { value: new Date(since).toISOString(), modifier: "GREATER_THAN" } } : { play_count: { value: 0, modifier: "GREATER_THAN" } },
  }, { heavy: true });
  const m = new Map();
  for (const sc of d.findScenes.scenes) {
    const plays = sc.play_history || [];
    const k = (days ? plays.filter((x) => Date.parse(x) >= since).length : plays.length || sc.play_count) || 1;
    for (const tg of sc.tags || []) {
      if (tg.id === app.favId) continue;
      const e = m.get(tg.id) || { tag: tg, n: 0 };
      e.n += k;
      m.set(tg.id, e);
    }
  }
  return [...m.values()].sort((a, b) => b.n - a.n).slice(0, n).map((e) => e.tag);
}

// The scenes with any (or all) of the tags ...
export const tagsFilter = (ids, all) => ({ tags: { value: ids, modifier: all && ids.length > 1 ? "INCLUDES_ALL" : "INCLUDES", depth: 0 } });
// ... in two parts: never watched, then not played for two weeks (watched since then: not in the list)
export function forYouParts() {
  const old = new Date(Date.now() - OLD_DAYS * 864e5).toISOString();
  return [{ play_count: { value: 0, modifier: "EQUALS" } }, { play_count: { value: 0, modifier: "GREATER_THAN" }, last_played_at: { value: old, modifier: "LESS_THAN" } }];
}
export const tagLinks = (tags) => tags.map((tg) => `<a href="#/scenes?tags=${esc(tg.id)}&played=no">${esc(tg.name)}</a>`).join(", ");

export async function render(main, params, query) {
  const saved = Object.assign({ top: 3, days: 7, all: false }, store.get("forYou", {}));
  const num = (v, d) => (v == null || v === "" || isNaN(Number(v)) ? d : Number(v));
  let top = Math.max(1, Math.min(FY_MAX, Math.round(num(query.top, num(saved.top, 3)))));
  let days = num(query.days, num(saved.days, 7));
  if (!FY_DAYS.includes(days)) days = 7;
  let all = query.all != null ? query.all === "1" : !!saved.all;
  let tags = []; // [{ id, name }]
  let counts = null; // [never watched, not played for two weeks] (once the list knows)
  let state = "busy"; // busy | ok | none | error
  let b = null;
  let seq = 0;
  let dead = false;

  main.innerHTML = `
    <header class="kb-head">
      <div class="kb-head-title">
        <h1 class="kb-h1">${t("For you")}</h1>
        <p class="kb-sub kb-fy-why" data-why></p>
      </div>
    </header>
    <div class="kb-fy-bar" data-fybar>
      <label class="kb-range kb-fy-top" title="${esc(t("How many of the tags you watched most pick the scenes"))}"><span>${t("Top tags")}</span><input type="range" min="1" max="${FY_MAX}" step="1" data-fytop value="${top}" aria-label="${esc(t("Top tags"))}"><b data-fytopn>${top}</b></label>
      <span class="kb-fy-group"><span class="kb-fy-lab">${t("History")}</span><span class="kb-seg" data-fydays role="group" aria-label="${esc(t("History"))}">${FY_DAYS.map((d) => `<button type="button" data-days="${d}">${d ? esc(t("{n} days", { n: d })) : t("All time")}</button>`).join("")}</span></span>
      <span class="kb-seg" data-fymode role="group" title="${esc(t("Scenes with any of these tags, or only those with all of them"))}"><button type="button" data-mode="any">${t("Any tag")}</button><button type="button" data-mode="all">${t("All tags")}</button></span>
    </div>
    <div data-fyempty></div>
    <section data-browser></section>`;
  const $ = (s) => main.querySelector(s);
  const host = $("[data-browser]");

  function paint() {
    $("[data-fytop]").value = String(top);
    $("[data-fytopn]").textContent = String(top);
    main.querySelectorAll("[data-days]").forEach((x) => x.classList.toggle("is-on", Number(x.dataset.days) === days));
    main.querySelectorAll("[data-mode]").forEach((x) => x.classList.toggle("is-on", (x.dataset.mode === "all") === all));
    const why = $("[data-why]");
    if (state === "busy") return void (why.textContent = t("Finding the tags you watched most …"));
    if (state === "error") return void (why.textContent = t("The tags you watched most couldn't be found."));
    if (state === "none") return void (why.textContent = days ? t("Nothing watched in the last {n} days.", { n: days }) : t("Nothing watched yet."));
    const split = counts ? [counts[0] ? t("{n} never watched", { n: fmtNum(counts[0]) }) : "", counts[1] ? t("{n} not played for two weeks", { n: fmtNum(counts[1]) }) : ""].filter(Boolean).join(t(", then ")) : "";
    why.innerHTML = `${esc(t("because you watched"))} ${tagLinks(tags)}${split ? ` <span class="kb-fy-split">· ${esc(split)}</span>` : ""}`;
  }

  // The list: built once, asked again when the tags or Any / All change
  function list() {
    counts = null;
    paint();
    const empty = $("[data-fyempty]");
    if (state !== "ok") {
      if (b) b.destroy();
      b = null;
      host.innerHTML = "";
      host.hidden = true;
      empty.innerHTML = state === "none" ? `<div class="kb-empty"><b>${days ? t("Nothing watched in that time") : t("Nothing watched yet")}</b><p>${days ? t("The tags come from the scenes you watched. Pick a longer history.") : t("Watch a few scenes: their tags pick the list here.")}</p></div>` : "";
      return;
    }
    host.hidden = false;
    empty.innerHTML = "";
    if (b) return b.reload();
    b = mediaBrowser(host, {
      kinds: ["scene"],
      query: parseHash().query, // (the address as it is now: its order, sort and filters)
      page: "foryou",
      defaults: { scene: { sort: "random" } },
      // (in an AND of its own: a tag picked in Filter is asked for on top of these, it doesn't replace them)
      base: () => ({ filter: { AND: tagsFilter(tags.map((x) => x.id), all) } }),
      parts: () => forYouParts(),
      onParts: (c) => {
        counts = c;
        paint();
      },
    });
  }

  // The tags: the ones in the address (Back, a reload: the same list), else the top ones anew
  async function pick(fresh) {
    const my = ++seq;
    state = "busy";
    paint();
    try {
      let got = [];
      const ids = fresh ? [] : String(query.because || "").split(",").filter(Boolean);
      if (ids.length) got = (await Promise.all(ids.map((id) => gql(`query($id: ID!) { findTag(id: $id) { id name } }`, { id }).then((d) => d.findTag).catch(() => null)))).filter(Boolean);
      if (!got.length) got = await topTags(days, top);
      if (my !== seq || dead || !main.isConnected) return; // (another page opened meanwhile: its address stays as it is)
      tags = got;
      state = tags.length ? "ok" : "none";
    } catch (e) {
      if (my !== seq || dead || !main.isConnected) return;
      tags = [];
      state = "error";
      errorToast(e, "For you");
    }
    setQuery({ top, days, all: all ? "1" : "0", because: tags.map((x) => x.id).join(",") });
    list();
  }

  const keep = () => store.set("forYou", { top, days, all });
  const bar = $("[data-fybar]");
  bar.addEventListener("click", (e) => {
    const d = e.target.closest("[data-days]");
    if (d && Number(d.dataset.days) !== days) {
      days = Number(d.dataset.days);
      keep();
      return pick(true);
    }
    const m = e.target.closest("[data-mode]");
    if (m && (m.dataset.mode === "all") !== all) {
      all = m.dataset.mode === "all";
      keep();
      setQuery({ all: all ? "1" : "0" });
      if (state === "ok") list(); // (the same tags)
      else paint();
    }
  });
  const slider = $("[data-fytop]");
  slider.addEventListener("input", () => ($("[data-fytopn]").textContent = slider.value));
  slider.addEventListener("change", () => {
    const n = Number(slider.value);
    if (n === top) return;
    top = n;
    keep();
    pick(true);
  });

  await pick(false);
  return () => {
    dead = true;
    if (b) b.destroy();
  };
}
