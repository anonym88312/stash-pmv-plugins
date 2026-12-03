// "Find" in Discover's window for a scene the library lacks: search the torrent source set up under Discover → Settings
// (Jackett, Prowlarr or both, backend ssd_search) and hand a result to the downloader (ssd_push). And the filters for such
// results, one saved set that stashDiscover's own scene window uses too (ssdpage.js). From stashtinker's changes (#42).

import { esc, icon, store } from "../ui.js";
import { t } from "../i18n.js";
import { runBackend } from "../interactive.js";

// ---------- what to search for ----------

// the woman of the scene (a box gender, else one linked in the library as a woman), else the first performer
function findPerformer(x, idx) {
  const names = x.performers || [];
  const g = x.performer_genders || [];
  for (let i = 0; i < names.length; i++) if (names[i] && /^(FEMALE|TRANSGENDER_FEMALE)$/.test(g[i] || "")) return names[i];
  if (idx && idx.women) for (let i = 0; i < names.length; i++) if (names[i] && idx.women.has((x.performer_ids || [])[i])) return names[i];
  if (g.some(Boolean)) for (let i = 0; i < names.length; i++) if (names[i] && g[i] !== "MALE") return names[i];
  return names.find(Boolean) || "";
}

export function findQueries(x, idx) {
  const out = [];
  const pf = findPerformer(x, idx);
  const studio = String(x.studio || "").replace(/[^\p{L}\p{N}]/gu, "");
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(x.date || "");
  if (studio && pf) out.push({ q: `${studio} ${pf}`, label: "Studio and performer" });
  if (m && pf) out.push({ q: `${m[1].slice(2)} ${m[2]} ${m[3]} ${pf}`, label: "Date and performer" });
  if (x.title) out.push({ q: x.title, label: "Title" });
  return out.filter((c, i) => out.findIndex((d) => d.q === c.q) === i);
}

const normT = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
// the scene's date in the usual release-name forms, one day either side (some trackers are often a day off)
export function dateForms(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || "");
  if (!m) return [];
  const base = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  const out = [];
  for (const off of [-1, 0, 1]) {
    const d = new Date(base + off * 86400000);
    const y = String(d.getUTCFullYear()), mo = String(d.getUTCMonth() + 1).padStart(2, "0"), da = String(d.getUTCDate()).padStart(2, "0");
    out.push(`${y.slice(2)} ${mo} ${da}`, `${y} ${mo} ${da}`, `${da} ${mo} ${y}`, `${da} ${mo} ${y.slice(2)}`);
  }
  return out;
}
const ANY_DATE = /(^| )((19|20)\d{2} [01]\d [0-3]\d|[0-3]\d [01]\d (19|20)\d{2}|\d{2} [01]\d [0-3]\d)( |$)/;
// right date first, then undated, then other dates; seeders inside each group
export function rankFind(list, iso) {
  const forms = dateForms(iso);
  const score = (r) => {
    const tn = ` ${normT(r.title)} `;
    if (forms.some((f) => tn.includes(` ${f} `))) return 2;
    return ANY_DATE.test(tn.trim()) ? 0 : 1;
  };
  return list
    .map((r, i) => ({ r, i, s: score(r) }))
    .sort((a, b) => b.s - a.s || (b.r.seeders || 0) - (a.r.seeders || 0) || a.i - b.i)
    .map((o) => Object.assign({}, o.r, { dateHit: o.s === 2 }));
}

// ---------- filters for torrent results ----------
// Kept in store "torrentFilter": { minSeed, quality: "" | "1080" | "2160", minGB, maxGB, hide: [site names] }

const RF_KEY = "torrentFilter";
const RF_Q = { 1080: /(^|[^a-z0-9])(1080p|2160p|4k|uhd)([^a-z0-9]|$)/i, 2160: /(^|[^a-z0-9])(2160p|4k|uhd)([^a-z0-9]|$)/i };
const GIB = 1073741824;

export function rfLoad() {
  const f = store.get(RF_KEY, {}) || {};
  const num = (v) => Math.max(0, Number(v) || 0);
  return { minSeed: num(f.minSeed), quality: RF_Q[f.quality] ? String(f.quality) : "", minGB: num(f.minGB), maxGB: num(f.maxGB),
    hide: Array.isArray(f.hide) ? f.hide.filter(Boolean).map(String) : [] };
}
export const rfActive = (f) => !!(f && (f.minSeed || f.quality || f.minGB || f.maxGB || f.hide.length));
// unknown seeders count as 0; an unknown size (0) passes the size limits
export function rfApply(list, f) {
  if (!rfActive(f)) return (list || []).slice();
  return (list || []).filter((r) => {
    if (f.minSeed && !((r.seeders > 0 ? r.seeders : 0) >= f.minSeed)) return false;
    if (f.quality && !RF_Q[f.quality].test(String(r.title || ""))) return false;
    const gb = (Number(r.size) || 0) / GIB;
    if (f.minGB && gb && gb < f.minGB) return false;
    if (f.maxGB && gb && gb > f.maxGB) return false;
    if (f.hide.length && f.hide.includes(String(r.tracker || ""))) return false;
    return true;
  });
}

// the row: seeders at least, quality, size in GB, one chip per site in these results (tap = hide / show), how many show, reset
export function rfRow(host, all, onChange) {
  let f = rfLoad();
  const sites = new Map();
  (all || []).forEach((r) => r.tracker && sites.set(r.tracker, (sites.get(r.tracker) || 0) + 1));
  const siteList = [...sites.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  host.innerHTML = `<div class="kb-rf" role="group" aria-label="${esc(t("Result filters"))}">
    <label class="kb-rf-l">${esc(t("Seeders at least"))} <input class="kb-field kb-rf-n" type="number" min="0" step="1" inputmode="numeric" data-rf-seed value="${f.minSeed || ""}" placeholder="0"></label>
    <select class="kb-field" data-rf-q aria-label="${esc(t("Quality"))}"><option value="">${esc(t("Any quality"))}</option><option value="1080">${esc(t("1080p or better"))}</option><option value="2160">2160p / 4K</option></select>
    <label class="kb-rf-l">GB <input class="kb-field kb-rf-n" type="number" min="0" step="0.5" inputmode="decimal" data-rf-min value="${f.minGB || ""}" placeholder="min" aria-label="${esc(t("Smallest size in GB"))}"> – <input class="kb-field kb-rf-n" type="number" min="0" step="0.5" inputmode="decimal" data-rf-max value="${f.maxGB || ""}" placeholder="max" aria-label="${esc(t("Largest size in GB"))}"></label>
    ${siteList.length > 1 ? `<span class="kb-rf-sites">${siteList.map(([n, c]) => `<button type="button" class="kb-chip${f.hide.includes(n) ? " is-off" : ""}" data-rf-site="${esc(n)}" aria-pressed="${!f.hide.includes(n)}" title="${esc(t("Tap to hide or show this site"))}">${esc(n)} (${c})</button>`).join("")}</span>` : ""}
    <span class="kb-rf-c" data-rf-count></span>
    <button type="button" class="kb-btn is-ghost" data-rf-reset hidden>${esc(t("Reset filters"))}</button>
  </div>`;
  const $ = (q) => host.querySelector(q);
  $("[data-rf-q]").value = f.quality;
  const count = () => {
    const n = rfApply(all, f).length;
    $("[data-rf-count]").textContent = rfActive(f) ? t("{a} of {b} shown", { a: n, b: (all || []).length }) : "";
    $("[data-rf-reset]").hidden = !rfActive(f);
  };
  const changed = () => {
    store.set(RF_KEY, f);
    count();
    onChange(f);
  };
  let timer = 0;
  const num = (el, key) =>
    el.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(() => ((f = Object.assign({}, f, { [key]: Math.max(0, Number(el.value) || 0) })), changed()), 350);
    });
  num($("[data-rf-seed]"), "minSeed");
  num($("[data-rf-min]"), "minGB");
  num($("[data-rf-max]"), "maxGB");
  $("[data-rf-q]").onchange = (e) => ((f = Object.assign({}, f, { quality: e.target.value })), changed());
  // (on the row itself, not on its host: the host stays when the row is built again)
  host.firstElementChild.addEventListener("click", (e) => {
    const b = e.target.closest("[data-rf-site]");
    if (b) {
      const n = b.dataset.rfSite;
      f = Object.assign({}, f, { hide: f.hide.includes(n) ? f.hide.filter((x) => x !== n) : f.hide.concat([n]) });
      b.classList.toggle("is-off", f.hide.includes(n));
      b.setAttribute("aria-pressed", !f.hide.includes(n));
      return changed();
    }
    if (e.target.closest("[data-rf-reset]")) {
      clearTimeout(timer);
      f = { minSeed: 0, quality: "", minGB: 0, maxGB: 0, hide: [] };
      host.querySelectorAll("input").forEach((i) => (i.value = ""));
      $("[data-rf-q]").value = "";
      host.querySelectorAll("[data-rf-site]").forEach((x) => (x.classList.remove("is-off"), x.setAttribute("aria-pressed", "true")));
      changed();
    }
  });
  count();
  return { get: () => f };
}

// ---------- the panel in the scene window ----------

export function openFind(dialog, x, idx) {
  let box = dialog.querySelector(".kb-find");
  if (box) return box.querySelector("input").focus();
  const cands = findQueries(x, idx);
  box = document.createElement("div");
  box.className = "kb-find";
  box.innerHTML = `
    <div class="kb-find-bar"><input class="kb-field" type="text" data-fq aria-label="${esc(t("Search text"))}"><button type="button" class="kb-btn is-primary" data-go>${icon("search")}<span>${esc(t("Search"))}</span></button></div>
    <div class="kb-find-alts"></div>
    <div data-out></div>`;
  dialog.appendChild(box);
  const input = box.querySelector("[data-fq]");
  const go = box.querySelector("[data-go]");
  const out = box.querySelector("[data-out]");
  const alts = box.querySelector(".kb-find-alts");
  input.value = cands.length ? cands[0].q : "";
  const paintAlts = () => {
    const rest = cands.filter((c) => c.q !== input.value.trim());
    alts.innerHTML = rest.length ? `<span>${esc(t("Try another search:"))}</span>` + rest.map((c, i) => `<button type="button" class="kb-chip" data-alt="${i}" title="${esc(c.q)}">${esc(t(c.label))}</button>`).join("") : "";
    alts.querySelectorAll("[data-alt]").forEach((b) => (b.onclick = () => ((input.value = rest[+b.dataset.alt].q), run())));
  };
  const msg = (text) => `<p class="kb-find-msg">${esc(text)}</p>`;
  const why = (e) => String((e && e.message) || e);

  // the results of one search: the filter row, and under it the list (drawn again when a filter changes)
  const showResults = (r, all) => {
    const warn = (r.warnings || []).length ? msg(r.warnings.join(" · ")) : ""; // (both sources asked, one failed)
    out.innerHTML = `${warn}<div data-rf></div><div data-list></div>`;
    const listEl = out.querySelector("[data-list]");
    const pushed = new Set(); // (results already handed over, kept across a change of the filters)
    let list = [];
    const paint = (filt) => {
      list = rfApply(all, filt);
      const hidden = all.length - list.length;
      const head = [
        t("{n} results – the right date first", { n: list.length }),
        r.truncated ? t("showing {a} of {b}", { a: r.shown, b: r.count }) : "",
        hidden ? t("{n} hidden by the filters", { n: hidden }) : "",
      ].filter(Boolean).join(" · ");
      listEl.innerHTML =
        msg(head) +
        list.map((res, i) => {
          const meta = [res.tracker, res.size_human, res.seeders >= 0 ? `S: ${res.seeders}` : "", res.leechers >= 0 ? `L: ${res.leechers}` : "", res.dateHit ? t("date matches") : "", res.free ? t("freeleech") : ""].filter(Boolean).join(" · ");
          const canPush = res.magnet || /^(https?:\/\/|magnet:)/i.test(res.link || "");
          return `<div class="kb-find-row${res.dateHit ? " is-date" : ""}">
            <div class="kb-find-info"><div class="kb-find-t">${esc(res.title)}</div><div class="kb-find-m">${esc(meta)}</div></div>
            <div class="kb-find-acts">
              ${!res.magnet && /^https?:\/\//i.test(res.link || "") ? `<a class="kb-btn" href="${esc(res.link)}" target="_blank" rel="noopener noreferrer">${esc(t("Open link"))}</a>` : ""}
              ${canPush ? `<button type="button" class="kb-btn is-primary" data-push="${i}"${pushed.has(res) ? " disabled" : ""}>${esc(pushed.has(res) ? t("Sent") : t("Send to downloader"))}</button>` : ""}
            </div></div>`;
        }).join("");
    };
    listEl.addEventListener("click", async (e) => {
      const b = e.target.closest("[data-push]");
      if (!b || b.disabled) return;
      const res = list[+b.dataset.push];
      b.disabled = true;
      b.textContent = t("Sending …");
      try {
        await runBackend({ mode: "ssd_push", magnet: res.magnet || "", link: res.magnet ? "" : res.link || "" });
        pushed.add(res);
        b.textContent = t("Sent");
      } catch (err) {
        b.disabled = false;
        b.textContent = t("Failed – try again");
        listEl.querySelectorAll(".kb-find-fail").forEach((p) => p.remove());
        listEl.insertAdjacentHTML("afterbegin", `<p class="kb-find-msg kb-find-fail">${esc(why(err))}</p>`);
      }
    });
    const row = rfRow(out.querySelector("[data-rf]"), all, paint);
    paint(row.get());
  };

  let seq = 0;
  const run = async () => {
    const q = input.value.trim();
    if (!q) return input.focus();
    const mine = ++seq;
    paintAlts();
    go.disabled = true;
    out.innerHTML = msg(t("Searching …"));
    try {
      const r = await runBackend({ mode: "ssd_search", query: q });
      if (mine !== seq) return;
      const all = rankFind(r.results || [], x.date);
      if (!all.length) out.innerHTML = ((r.warnings || []).length ? msg(r.warnings.join(" · ")) : "") + msg(t("Nothing found for “{q}”.", { q }));
      else showResults(r, all);
    } catch (e) {
      if (mine === seq) out.innerHTML = msg(t("Search failed") + ": " + why(e));
    } finally {
      if (mine === seq) go.disabled = false;
    }
  };
  go.onclick = run;
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") (e.preventDefault(), run());
  });
  paintAlts();
  run();
  box.scrollIntoView({ behavior: "smooth", block: "nearest" });
}
