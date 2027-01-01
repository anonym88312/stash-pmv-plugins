// Stash UI – app frame: router, navigation rail, overlays.

import { esc, icon, store, errorToast, fmtNum, $, folderMode, setRatingSystem, closeWindows, reloadIfUpdated } from "./ui.js";
import { t, initLang } from "./i18n.js";
import { loadExtensions, setHost, extensionsReady, routeInfo, hasNav } from "./ext.js";
import { gql, loadFolders, favoriteTagId, stats, abortRoute } from "./api.js";
import { isLarge } from "./scale.js";
import { applyTheme, initAmbient } from "./theme.js";
import { LATEST } from "./changelog.js";
import { visibleRail, navIcon } from "./railcfg.js";
import { lockAll, roomHidden, normPath } from "./hidden.js";
import { inPane } from "./pane.js";

applyTheme(); // chosen colors before anything is drawn
initAmbient();
import("./perfhover.js"); // performer cards: other pictures while the mouse rests on one
import("./fx.js").then((m) => m.applyFx()); // effects layer (Settings → This interface → Effects)
import("./searchclear.js").then((m) => m.initSearchClear()); // "X" in search fields

// Install as an app: the worker only exists so browsers offer "Install" (needs https or localhost).
// The install prompt comes early, Settings → General picks it up later.
if ("serviceWorker" in navigator && window.isSecureContext) navigator.serviceWorker.register("sw.js").catch(() => {});
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  window.kbInstall = e;
  window.dispatchEvent(new Event("kb-installable"));
});

// ---------- Routes ----------
// Base views replace the content; overlays (player, image viewer) sit on top.

const ROUTES = [
  { re: /^$/, view: "home" },
  { re: /^foryou$/, view: "foryou" }, // For you, the whole list
  { re: /^folders$/, view: "folder" },
  { re: /^folder\/(\d+)$/, view: "folder", keys: ["id"] },
  { re: /^scenes$/, view: "list", params: { kind: "scene" } },
  { re: /^images$/, view: "list", params: { kind: "image" } },
  { re: /^galleries$/, view: "list", params: { kind: "gallery" } },
  { re: /^video-folders$/, view: "videofolders" },
  { re: /^editor$/, view: "editor" },
  { re: /^discover$/, view: "discover" },
  { re: /^gallery\/(\d+)$/, view: "gallery", keys: ["id"] },
  { re: /^tags$/, view: "tags" },
  { re: /^tag\/(\d+)$/, view: "tag", keys: ["id"] },
  { re: /^studios$/, view: "studios" },
  { re: /^studio\/(\d+)$/, view: "studios", keys: ["id"] },
  { re: /^groups$/, view: "groups" },
  { re: /^group\/(\d+)$/, view: "groups", keys: ["id"] },
  { re: /^markers$/, view: "markers" },
  { re: /^performers$/, view: "performers" },
  { re: /^performer\/(\d+)$/, view: "performer", keys: ["id"] },
  { re: /^search$/, view: "search" },
  { re: /^history$/, view: "history" },
  { re: /^stats$/, view: "stats" },
  { re: /^playlists$/, view: "playlists" },
  { re: /^interactive$/, view: "funscripts" },
  { re: /^interactive\/files$/, view: "funscripts", params: { tab: "files" } },
  { re: /^interactive\/problems$/, view: "funscripts", params: { tab: "problems" } },
  { re: /^interactive\/dupes$/, view: "funscripts", params: { tab: "dupes" } },
  { re: /^interactive\/overview$/, view: "funscripts", params: { tab: "overview" } },
  { re: /^whatsnew$/, view: "whatsnew" },
  { re: /^versus$/, view: "versus" },
  { re: /^versus\/ranking$/, view: "versus", params: { tab: "ranking" } },
  { re: /^duplicates$/, view: "dupes" },
  { re: /^duplicates\/images$/, view: "imgdupes" }, // Duplicates → Images
  { re: /^tagger$/, view: "tagger" },
  { re: /^performer-tagger$/, view: "perftagger" },
  { re: /^queue$/, view: "queue" },
  { re: /^tasks$/, view: "tasks" },
  { re: /^split$/, view: "split" },
  { re: /^settings$/, view: "settings" },
  { re: /^settings\/([^/?]+)$/, view: "settings", keys: ["section"] },
  { re: /^plugins$/, view: "plugins" },
  { re: /^phone$/, view: "phone" },
  { re: /^sharing(?:\/(inbox|link|watch|send|chat|guide))?$/, view: "sharing", keys: ["tab"] },
  { re: /^extern\/([a-z-]+)$/, view: "embed", keys: ["name"] },
  { re: /^p\/([^/?]+)(?:\/(.*))?$/, view: "xroute", keys: ["plugin", "rest"] }, // pages of extension plugins (ext.js addRoute)
  { re: /^scene\/(\d+)$/, view: "player", keys: ["id"], overlay: true },
  { re: /^image\/(\d+)$/, view: "viewer", keys: ["id"], overlay: true },
];

export const app = {
  favId: null,
  pmvPlugin: undefined, // PMV Generator's plugin ID once known (null = not installed)
  base: null, // { key, cleanup }
  overlay: null,
  context: null, // list an overlay was opened from (for next/previous)
};

export function parseHash() {
  const raw = location.hash.replace(/^#\/?/, "");
  const [path, qs] = raw.split("?");
  const query = Object.fromEntries(new URLSearchParams(qs || ""));
  for (const r of ROUTES) {
    const m = path.match(r.re);
    if (m) {
      const params = Object.assign({}, r.params);
      (r.keys || []).forEach((k, i) => (params[k] = m[i + 1]));
      // a page of an extension plugin can ask to be an overlay (full screen, no menu)
      const ov = r.view === "xroute" ? !!((routeInfo(params.plugin, params.rest || "") || {}).route || {}).overlay : !!r.overlay;
      return { path, query, view: r.view, params, overlay: ov };
    }
  }
  return { path, query, view: "home", params: {}, overlay: false };
}

export function go(path, replace) {
  const h = "#/" + path.replace(/^#?\/?/, "");
  if (replace) {
    history.replaceState(null, "", h);
    route();
  } else if (location.hash === h) route();
  else location.hash = h; // triggers hashchange → route()
}

// Change query parameters of the current page without re-rendering (for filters/sorting)
export function setQuery(patch) {
  const r = parseHash();
  const q = Object.assign({}, r.query, patch);
  Object.keys(q).forEach((k) => (q[k] === "" || q[k] == null || q[k] === false) && delete q[k]);
  const qs = new URLSearchParams(q).toString();
  history.replaceState(keepEntry(), "", "#/" + r.path + (qs ? "?" + qs : "")); // keeps the page's scroll memory
  // The page that is open now has this address (otherwise closing a scene or an image opened from it would think the
  // page was left and build it again – at the top, with only the first page of the list)
  if (app.base && !app.overlay) app.base.hash = hashNow();
}

// Close an overlay: go back if it was opened over a page, otherwise to the home page
export function closeOverlay() {
  // (in split view the panes share the browser's history: going back could step a different pane)
  if (app.overlay && app.overlay.pushed && !inPane) history.back();
  else go(app.base ? app.base.hash.replace(/^#\/?/, "") : "", true);
}

// Called by split view before a pane's frame is taken away
if (inPane)
  window.kbLeave = () => {
    if (app.overlay && app.overlay.cleanup) app.overlay.cleanup();
    if (app.overlay) app.overlay.cleanup = null;
    document.querySelectorAll("video, audio").forEach((m) => m.pause());
  };

const loaders = {
  home: () => import("./views/home.js"),
  foryou: () => import("./views/foryou.js"),
  folder: () => import("./views/folder.js"),
  list: () => import("./views/list.js"),
  gallery: () => import("./views/gallery.js"),
  videofolders: () => import("./views/videofolders.js"),
  editor: () => import("./views/editor.js"),
  discover: () => import("./views/discover.js"),
  tags: () => import("./views/tags.js"),
  tag: () => import("./views/tag.js"),
  performers: () => import("./views/performers.js"),
  studios: () => import("./views/studios.js"),
  groups: () => import("./views/groups.js"),
  markers: () => import("./views/markers.js"),
  performer: () => import("./views/performer.js"),
  search: () => import("./views/search.js"),
  history: () => import("./views/history.js"),
  stats: () => import("./views/stats.js"),
  versus: () => import("./views/versus.js"),
  playlists: () => import("./views/playlists.js"),
  funscripts: () => import("./views/funscripts.js"),
  whatsnew: () => import("./views/whatsnew.js"),
  dupes: () => import("./views/dupes.js"),
  imgdupes: () => import("./views/imgdupes.js"),
  tagger: () => import("./views/tagger.js"),
  perftagger: () => import("./views/perftagger.js"),
  queue: () => import("./views/queue.js"),
  tasks: () => import("./views/tasks.js"),
  settings: () => import("./views/settings.js"),
  split: () => import("./views/split.js"),
  plugins: () => import("./views/plugins.js"),
  phone: () => import("./views/phone.js"),
  sharing: () => import("./views/sharing.js"),
  embed: () => import("./views/embed.js"),
  xroute: () => import("./views/xroute.js"),
  player: () => import("./views/player.js"),
  viewer: () => import("./views/viewer.js"),
};

const hashNow = () => (location.hash && location.hash !== "#" ? location.hash : "#/");

// Going from one scene / picture to the next: the one you leave stays in front, exactly as it is, until the new one –
// built right behind it – really shows its picture (r.ready). So neither the page underneath nor a black or loading
// player is ever seen. front = { el, free } – free: what the old view gives back only then (its video …)
let front = null;
function dropFront() {
  if (!front) return;
  const f = front;
  front = null;
  clearTimeout(f.wait);
  f.free.forEach((fn) => {
    try { fn(); } catch (e) { console.error("[Stash UI]", e); }
  });
  f.el.remove();
}

let routeSeq = 0;
async function route() {
  let r = parseHash();
  const seq = ++routeSeq;
  // a page of an extension plugin can only be found once the modules are loaded
  if (r.view === "xroute") {
    await extensionsReady();
    if (seq !== routeSeq) return;
    r = parseHash();
  }
  if (inPane && r.view === "split") return go("", true); // no split view inside split view
  closeWindows(); // drawers and dialogs of the page / scene you leave go with it
  window.dispatchEvent(new CustomEvent("stash:route", { detail: { path: r.path, view: r.view, params: r.params, query: r.query } }));
  const main = document.getElementById("main");
  const overlayRoot = document.getElementById("overlay-root");

  if (r.overlay) {
    // Keep the base page; if it's missing (direct call), put the home page underneath
    // (a scene never opens over split view: leaving it for one closes the panes)
    if (!app.base || /^#\/split\b/.test(app.base.hash)) {
      await mountBase({ view: "home", params: {}, query: {}, path: "" }, main, seq);
      app.base.hash = "#/";
      app.base.direct = true; // closing leads to the home page instead of out of the app
    }
    const prev = app.overlay;
    const pushed = !!(prev ? prev.pushed : app.base && app.base.hash !== hashNow() && !app.base.direct);
    if (prev && !front) {
      const f = (front = { el: prev.el, free: [], wait: 0 });
      f.el.classList.add("is-leaving"); // (takes no clicks any more)
      f.wait = setTimeout(() => f.el.classList.add("is-waiting"), 450); // the new one wasn't ready: a small sign that it's coming
      if (prev.cleanup) prev.cleanup((fn) => f.free.push(fn));
    } else if (prev) {
      // stepped on before the last one was ever seen: that one goes, the picture in front stays
      if (prev.cleanup) prev.cleanup();
      prev.el.remove();
    }
    const el = document.createElement("div");
    el.className = "kb-overlay-host" + (front ? " is-step is-fresh" : "");
    overlayRoot.insertBefore(el, front ? front.el : null); // (before it in the DOM = behind it)
    const ov = (app.overlay = { el, pushed, key: r.view + r.path });
    r.stepping = !!front;
    try {
      const mod = await loaders[r.view]();
      if (app.overlay !== ov) return;
      const cleanup = await mod.render(el, r.params, r.query, r);
      if (app.overlay !== ov) return void (cleanup && cleanup()); // left while it was being built
      ov.cleanup = cleanup;
      if (r.ready) await r.ready;
    } catch (e) {
      errorToast(e, "Couldn't open");
    }
    if (app.overlay === ov) dropFront();
    // from now on bars and panel may glide again (until here they had to be in place at once)
    requestAnimationFrame(() => requestAnimationFrame(() => el.classList.remove("is-fresh")));
    return;
  }

  if (app.overlay) {
    app.overlay.cleanup && app.overlay.cleanup();
    app.overlay.el.remove();
    app.overlay = null;
    dropFront();
    document.body.classList.remove("kb-noscroll");
    // Back on the same page: don't rebuild
    if (app.base && app.base.hash === hashNow()) return;
  }
  await mountBase(r, main, seq);
}

// ─── Back puts you where you were on a page ───
// Every page used to open at the top, Back included: go from the performers list to a performer, on to its edit page,
// then Back twice, and the list started over at the top. Each page (history entry) now gets an id in history.state;
// its scroll position is kept per id (sessionStorage, the last 60). Mounting a page whose entry already has an id
// means Back / Forward (a link click makes a new entry, without one), so the position comes back: the page is
// scrolled there as soon as it is tall enough (lists that load as you scroll get there page by page), for up to 8 s,
// and a touch, a wheel or a key from you stops it.
const SCROLL_KEY = "stashui.scrollMem";
let scrollMem = {};
try { scrollMem = JSON.parse(sessionStorage.getItem(SCROLL_KEY) || "{}") || {}; } catch (e) { scrollMem = {}; }
function keepEntry() {
  const s = history.state;
  return s && s.kbEntry ? { kbEntry: s.kbEntry } : null;
}
function entryOf() {
  const s = history.state;
  if (s && s.kbEntry) return { id: s.kbEntry, old: true };
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  try { history.replaceState(Object.assign({}, s || {}, { kbEntry: id }), "", location.href); } catch (e) {}
  return { id, old: false };
}
let scrollSaveT = 0, restoring = null;
function saveScroll() {
  if (!app.base || !app.base.entry || app.overlay || restoring) return;
  scrollMem[app.base.entry] = { y: Math.round(scrollY), at: Date.now() };
  clearTimeout(scrollSaveT);
  scrollSaveT = setTimeout(() => {
    const keys = Object.keys(scrollMem);
    if (keys.length > 60) keys.sort((a, b) => scrollMem[a].at - scrollMem[b].at).slice(0, keys.length - 60).forEach((k) => delete scrollMem[k]);
    try { sessionStorage.setItem(SCROLL_KEY, JSON.stringify(scrollMem)); } catch (e) {}
  }, 300);
}
addEventListener("scroll", saveScroll, { passive: true });
function stopRestore() {
  if (!restoring) return;
  clearInterval(restoring.timer);
  ["touchstart", "wheel", "keydown", "mousedown"].forEach((ev) => removeEventListener(ev, stopRestore, true));
  restoring = null;
}
function restoreScroll(y, seq) {
  stopRestore();
  const t0 = Date.now();
  const step = () => {
    if (seq !== routeSeq || app.overlay) return stopRestore();
    const h = document.documentElement.scrollHeight;
    if (h >= y + innerHeight - 4 || Date.now() - t0 > 8000) {
      scrollTo(0, Math.min(y, h));
      stopRestore();
      saveScroll();
    } else scrollTo(0, h); // the end of the list in view: the page loads its next part
  };
  restoring = { timer: setInterval(step, 120) };
  ["touchstart", "wheel", "keydown", "mousedown"].forEach((ev) => addEventListener(ev, stopRestore, true));
  step();
}

async function mountBase(r, main, seq) {
  abortRoute(); // what the page you left was still asking for isn't needed any more (an open player doesn't count: the page stays)
  if (app.base && app.base.cleanup) app.base.cleanup();
  lockAll(); // hidden folders open only on their own page (the folder page opens its folder again)
  stopRestore();
  const ent = entryOf(); // scroll memory
  const backY = ent.old && scrollMem[ent.id] ? scrollMem[ent.id].y : 0; // read before the scroll to the top below saves 0
  if (backY > 0) restoring = { timer: 0 }; // no saving until it's back there
  app.base = { hash: hashNow(), cleanup: null, entry: ent.id };
  document.getElementById("app").classList.remove("is-rail-open");
  markRail(r);
  // Every page gets a fresh element: event handlers of the previous page (e.g. "change" on main)
  // would otherwise keep running and react to the fields of the new page.
  const fresh = main.cloneNode(false);
  main.replaceWith(fresh);
  main = fresh;
  scrollTo(0, 0);
  try {
    const mod = await loaders[r.view]();
    if (seq !== routeSeq) return;
    app.base.cleanup = await mod.render(main, r.params, r.query, r);
    if (backY > 0 && seq === routeSeq) restoreScroll(backY, seq); // Back / Forward
  } catch (e) {
    if (reloadIfUpdated(e)) return;
    main.innerHTML = `<div class="kb-empty"><b>${t("That didn't work")}</b><p>${esc(e.message || e)}</p><a class="kb-btn" href="#/">${t("Go to the home page")}</a></div>`;
    console.error("[Stash UI]", e);
  }
  if (restoring && !restoring.timer) restoring = null; // a page that didn't get to restore doesn't block saving
}

// ---------- Navigation rail ----------

const folderOpen = new Set(store.get("folderOpen", []));
// ─── the menu's folder list ───
// The way to the folder whose page is open opens by itself while you are in it and closes again when you leave (it used
// to stay open, and the next arrow you tapped kept it for good – so it is cleared once, folderOpen2). A folder can also
// leave the menu: "In the menu" on its parent's page (or on the Folders page) picks which subfolders show; the one you
// are in shows anyway. menuSkip: the paths of the folders left out (this browser).
if (!store.get("folderOpen2", false)) {
  folderOpen.clear();
  store.set("folderOpen", []);
  store.set("folderOpenInit", false); // (a single top folder opens again, as on a first visit)
  store.set("folderOpen2", true);
}
let autoOpen = new Set(); // opened because the open folder lies inside
let autoFor; // the folder that was for
window.addEventListener("stash:menu-folders", () => renderTree());

// Group headings fold their group away (remembered) – handy with many plugins under Extensions
const railClosed = new Set(store.get("railClosed", []));
const groupHead = (key, extra = "", label = null) =>
  `<button type="button" class="kb-rail-group${railClosed.has(key) ? " is-closed" : ""}" data-railgrp="${esc(key)}" aria-expanded="${!railClosed.has(key)}">${label != null ? esc(label) : t(key)}${extra}<i class="kb-rail-caret"></i></button>`;
function paintRailGroups() {
  document.querySelectorAll("#rail [data-railbody]").forEach((b) => (b.hidden = railClosed.has(b.dataset.railbody) || (b.id === "savedtree" && !b.innerHTML)));
}

const navHtml = (it) =>
  it.xnav
    ? `<a href="${esc(it.xnav.href)}" data-match="${esc(it.match.source)}" data-xnav="${esc(it.xnav.key)}" title="${esc(it.label)}">${navIcon(it.icon)}<span>${esc(it.label)}</span>${it.xnav.count ? `<span class="kb-count" data-xcount="${esc(it.xnav.key)}"></span>` : ""}</a>`
    : it.action
    ? `<button type="button" data-action="${it.action}"${it.plugin ? ` data-plugin="${it.plugin}"` : ""} title="${esc(t(it.label))}">${icon(it.icon)}<span>${t(it.label)}</span></button>`
    : `<a href="#/${it.href}" data-match="${it.match.source}" title="${esc(t(it.label))}">${icon(it.icon)}<span>${t(it.label)}</span>${it.count ? `<span class="kb-count" data-count="${it.count}"></span>` : ""}</a>`;
const extHtml = (f) =>
  `<a href="${esc(f.href)}" data-ext="${esc(f.id)}" title="${esc(f.name)}">${f.icon ? `<img class="kb-ext-ic" alt="" src="${esc(f.icon)}">` : icon("plug")}<span>${esc(f.name)}</span></a>`;

// One group of the menu: its entries in a row, the folder tree where it sits
function groupHtml(g) {
  let out = "";
  let run = "";
  const flush = () => {
    if (run) out += `<nav class="kb-nav"${g.key ? ` data-railbody="${esc(g.key)}"` : ""}>${run}</nav>`;
    run = "";
  };
  for (const e of g.items) {
    if (e.saved) {
      flush();
      out += `${groupHead("Saved filters")}<div class="kb-tree" id="savedtree" data-railbody="Saved filters" hidden></div>`;
    } else if (e.folders) {
      flush();
      out += `${groupHead("Folders")}<div class="kb-tree" id="tree" data-railbody="Folders"><div class="kb-rail-foot">${t("Loading …")}</div></div>`;
    } else run += e.nav ? navHtml(e.nav) : extHtml(e.ext);
  }
  flush();
  const n = g.key === "Extensions" ? `<span class="kb-rail-n">${g.items.length}</span>` : "";
  return (g.key ? groupHead(g.key, n, g.custom ? g.name : null) : "") + out;
}

let extSig = "";
const extSigOf = () => JSON.stringify([store.get("extMode", "show"), store.get("extHidden", []), store.get("extFound", []).map((f) => [f.id, f.name, f.href, f.icon])]);
let pluginsOn = null; // plugins (by normalized id) that are installed and on; null = not asked yet

function renderRail() {
  const rail = document.getElementById("rail");
  extSig = extSigOf();
  rail.innerHTML =
    `<a class="kb-mark" href="#/" aria-label="${t("Stash, home page")}"><span>Stash</span></a>` +
    `<button type="button" class="kb-railmode-btn" data-action="railmode" title="${t("Menu: full, icons only, hidden")}" aria-label="${t("Menu: full, icons only, hidden")}">${icon("menu")}</button>` +
    `<button type="button" class="kb-nsfw-btn" data-action="nsfw" data-nsfwbtn aria-pressed="false" title="${t("NSFW mode: blur all pictures and previews")}" aria-label="${t("NSFW mode: blur all pictures and previews")}">${icon("eye")}</button>` +
    visibleRail().map(groupHtml).join("") +
    `<div class="kb-rail-foot" id="rail-foot"></div>`;

  paintRailGroups();
  setNewsDot();
  fillExtCounts();
  if (!rail._kbBound) {
    rail._kbBound = true;
    bindRail(rail);
  }
  refreshCounts();
  renderSaved();
  markRail(parseHash());
  pluginsOn ? applyPluginLinks() : refreshPluginLinks();
  import("./display.js").then((m) => m.applyDisplay()); // (the NSFW button shows its state)
}
window.addEventListener("stash:rail-changed", renderRail);

function bindRail(rail) {
  rail.addEventListener("click", (e) => {
    if (e.target.closest("[data-foldersall]")) {
      store.set("folderMode", "all");
      treeData = null;
      return renderRail();
    }
    const gh = e.target.closest("[data-railgrp]");
    if (gh) {
      const k = gh.dataset.railgrp;
      railClosed.has(k) ? railClosed.delete(k) : railClosed.add(k);
      store.set("railClosed", [...railClosed]);
      gh.classList.toggle("is-closed", railClosed.has(k));
      gh.setAttribute("aria-expanded", !railClosed.has(k));
      return paintRailGroups();
    }
    const c = e.target.closest("[data-fold]");
    if (c) {
      e.preventDefault();
      const id = c.dataset.fold;
      if (folderOpen.has(id) || autoOpen.has(id)) {
        folderOpen.delete(id);
        autoOpen.delete(id); // (closed by hand while inside)
      } else folderOpen.add(id);
      store.set("folderOpen", [...folderOpen]);
      renderTree();
      return;
    }
    const a = e.target.closest("[data-action]");
    if (a) document.getElementById("app").classList.remove("is-rail-open");
    if (a && a.dataset.action === "storm") openStorm();
    if (a && a.dataset.action === "pmv") location.href = PMV_PAGE;
    if (a && a.dataset.action === "railmode") {
      import("./display.js").then((m) => m.cycleRail());
      document.getElementById("app").classList.remove("is-rail-open");
      return;
    }
    if (a && a.dataset.action === "nsfw") {
      import("./display.js").then((m) => m.toggleNsfw());
      document.getElementById("app").classList.remove("is-rail-open");
    }
    if (a && a.dataset.action === "log") import("./eventlog.js").then((m) => m.toggleLog());
  });
}

// Menu entries of companion plugins (Media Storm, PMV Generator) only show when they're installed and on
// Matched by ID or name, ignoring case and separators – a copy installed under another folder
// name (e.g. "MediaStorm", "media-storm") is still found
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const applyPluginLinks = () => document.querySelectorAll("#rail [data-plugin]").forEach((b) => (b.hidden = !pluginsOn.has(norm(b.dataset.plugin))));
export const PMV_PAGE = "/plugin/pmvGenerator/assets/index.html?from=stashui"; // so its links lead back here
async function refreshPluginLinks() {
  let on;
  let plugins;
  try {
    // paths only exists on newer Stash versions – without it, only own pages are found
    plugins = (await gql(`query { plugins { id name version enabled tasks { name } settings { name } paths { javascript } } }`).catch(() => gql(`query { plugins { id name version enabled tasks { name } settings { name } } }`))).plugins;
    on = new Set(plugins.filter((p) => p.enabled).flatMap((p) => [norm(p.id), norm(p.name)]));
    // Its backend cuts sound out of videos – the real ID is needed, the folder may be named differently
    const pmv = plugins.find((p) => p.enabled && (norm(p.id) === "pmvgenerator" || norm(p.name) === "pmvgenerator"));
    app.pmvPlugin = pmv ? pmv.id : null;
  } catch (e) {
    loadExtensions([]).catch(() => {}); // (pages of extension plugins stop waiting)
    return; // unknown – leave the entries visible
  }
  pluginsOn = on;
  applyPluginLinks();
  const others = plugins.filter((p) => p.enabled && !OWN.has(norm(p.id)));
  paintExtensions(others);
  // Extension modules (ext.js); one that brings its own menu entries is left out of the automatic scan above
  loadExtensions(plugins.filter((p) => p.enabled && norm(p.id) !== "stashui")).catch(() => {}).then(() => {
    if (others.some((p) => hasNav(p.id))) renderRail();
  });
}

// ---------- Other people's plugins ----------
// Every enabled plugin gets a menu entry, pointing to the best place it has:
// 1. its own web page in its assets (e.g. Stash TV's /plugin/stash-tv/assets/app/) – opened directly
// 2. a page it registers inside classic Stash (PluginApi.register.route) – opened embedded
// 3. only tasks/settings – its card on the Plugins page, unfolded
// 4. only additions to classic Stash with a menu button there (e.g. an overlay) – classic Stash, where it runs
// What was found is kept per plugin version.
const OWN = new Set(["stashui", "mediastorm", "pmvgenerator"]);
const EXT_KEY = "extPlugins7"; // v4: every plugin, routes also via variables; v6: plugin icon; v7: Stats-page plugins

// A real page – not a folder listing: Stash's file server answers ".../index.html" of a folder without
// that file by listing the folder (a bare <pre> with links, no head, body or scripts)
async function pageExists(url) {
  try {
    const r = await fetch(url, { method: "GET", cache: "no-store" });
    if (!r.ok || !/html/.test(r.headers.get("content-type") || "")) return false;
    const html = (await r.text()).slice(0, 4000);
    const listing = /<pre>\s*(<a href=[^>]*>[^<]*<\/a>\s*)*<\/pre>/i.test(html) && !/<(head|body|script|title|div)\b/i.test(html);
    return !listing && /<(html|head|body|script|div|title)\b/i.test(html);
  } catch (e) {
    return false;
  }
}

// A plugin can bring its own symbol for the menu: icon.svg / icon.png / icon.webp next to its page
async function findIcon(base) {
  for (const f of ["icon.svg", "icon.png", "icon.webp"]) {
    try {
      const r = await fetch(base + f, { method: "GET", cache: "no-store" });
      if (r.ok && /^image\//.test(r.headers.get("content-type") || "")) return base + f;
    } catch (e) { /* none */ }
  }
  return "";
}

async function findPages(p) {
  const base = `/plugin/${encodeURIComponent(p.id)}/assets/`;
  const pages = [];
  // Folders are asked for directly: Stash then delivers their index.html (or a listing, which doesn't
  // count). ".../app/index.html" itself doesn't work – Stash redirects it to a wrong relative address.
  for (const dir of ["app/", "dist/", "ui/", "web/", ""]) {
    const probe = base + dir;
    const open = probe;
    if (await pageExists(probe)) {
      // Cross-check: if a page that can't exist also "exists", the server answers everything with its
      // own start page – then this one doesn't count either
      if (!(await pageExists(base + "kb-no-such-page-" + Date.now() + ".html"))) pages.push({ kind: "page", url: open });
      break;
    }
  }
  // Pages registered in classic Stash: found in the plugin's own JavaScript
  let navButton = false; // puts a button into classic Stash's menu
  for (const js of ((p.paths && p.paths.javascript) || []).slice(0, 4)) {
    try {
      const src = await (await fetch(js)).text();
      if (/MainNavBar|navbar-nav|nav-link|navbar-buttons/.test(src)) navButton = true;
      // A plugin that fills classic Stash's own Stats page (e.g. Insights): that page, embedded
      if (/location\.pathname/.test(src) && /\^\\\/stats\\\/\?\$|pathname\s*===?\s*["'`]\/stats\/?["'`]/.test(src) && !pages.some((x) => x.route === "/stats")) pages.push({ kind: "route", route: "/stats" });
      // register.route("/plugin/x", …) – or with the path in a variable: then the "/plugin/x" strings
      // of a script that registers routes at all
      const re = /register\.route\(\s*["'`](\/[^"'`\s]+)["'`]/g;
      const loose = /register\.route\(/.test(src) ? /["'`](\/plugins?\/[A-Za-z0-9_-]+)["'`]/g : null;
      let m;
      for (const r of [re, loose].filter(Boolean)) {
        while ((m = r.exec(src)) && pages.length < 4) {
          if (!pages.some((x) => x.route === m[1])) pages.push({ kind: "route", route: m[1] });
        }
      }
    } catch (e) { /* not readable */ }
  }
  if (!pages.length && ((p.tasks && p.tasks.length) || (p.settings && p.settings.length))) pages.push({ kind: "card" });
  // Only additions to classic Stash with a menu button of their own (e.g. an overlay you switch on there) –
  // not libraries, font loaders or themes
  else if (!pages.length && navButton && !/theme/i.test(p.name)) pages.push({ kind: "classic" });
  if (pages.length) {
    const ic = await findIcon(base);
    if (ic) pages.forEach((pg) => (pg.icon = ic));
  }
  return pages;
}

async function paintExtensions(list) {
  const cache = store.get(EXT_KEY, {});
  const found = [];
  for (const p of list) {
    const key = p.id + "@" + (p.version || "");
    if (!cache[key]) cache[key] = await findPages(p);
    cache[key].forEach((pg, i) => found.push({ name: p.name + (i && pg.route ? " – " + pg.route.split("/").pop() : ""), id: p.id, ...pg }));
  }
  // Only keep what belongs to installed versions
  const keep = new Set(list.map((p) => p.id + "@" + (p.version || "")));
  Object.keys(cache).forEach((k) => keep.has(k) || delete cache[k]);
  store.set(EXT_KEY, cache);
  try {
    ["stashui.extPlugins", "stashui.extPlugins2", "stashui.extPlugins3", "stashui.extPlugins4", "stashui.extPlugins6"].forEach((k) => localStorage.removeItem(k)); // older results
  } catch (e) { /* blocked */ }
  const href = (f) =>
    f.kind === "page" ? f.url
    : f.kind === "route" ? "#/extern/classic?path=" + encodeURIComponent(f.route)
    : f.kind === "card" ? "#/plugins?focus=" + encodeURIComponent(f.id)
    : "#/extern/classic";
  // Settings → This interface can hide the whole group or single plugins; the menu draws them (railcfg.js)
  store.set("extFound", found.map((f) => ({ id: f.id, name: f.name, href: href(f), icon: f.icon || "" })));
  if (extSigOf() !== extSig) renderRail();
}
window.addEventListener("stash:plugins-changed", refreshPluginLinks);

let treeData = null;
window.addEventListener("stash:library-changed", () => {
  treeData = null;
  renderTree();
  refreshCounts();
});
async function renderTree() {
  const box = document.getElementById("tree");
  if (!box) return;
  await isLarge(); // a big library: no folder counting on its own
  if (folderMode() !== "all") {
    // not drawn (a big library, or switched off): say so, and offer it – counting the folders reads the whole library
    box.innerHTML = `<div class="kb-rail-foot">${store.get("folderMode") ? t("The folder tree is off in Settings.") : t("The folder tree is off – your library is big.")}</div><button type="button" class="kb-btn is-ghost" data-foldersall>${t("Show the folder tree here")}</button> <a class="kb-rail-foot" href="#/folders">${t("Open the Folders page")}</a>`;
    return;
  }
  try {
    treeData = treeData || (await loadFolders());
  } catch (e) {
    box.innerHTML = `<div class="kb-rail-foot">${e.skipped ? t("Folders weren't loaded – open the Folders page.") : t("Couldn't load folders")}</div>`;
    return;
  }
  const cur = parseHash();
  const activeId = cur.view === "folder" ? cur.params.id : null;
  // Always show a single root folder expanded
  if (treeData.roots.length === 1 && !store.get("folderOpenInit", false)) {
    folderOpen.add(treeData.roots[0].id);
    store.set("folderOpenInit", true);
    store.set("folderOpen", [...folderOpen]);
  }
  // Expand the path to the active folder automatically (only while it is open, see autoOpen)
  if (activeId !== autoFor) {
    autoFor = activeId;
    autoOpen = new Set();
    for (let n = activeId && treeData.nodes.get(activeId); n && n.parent; n = treeData.nodes.get(n.parent)) autoOpen.add(n.parent);
  }
  const skip = new Set(store.get("menuSkip", [])); // (folders left out of the menu)
  const listed = (k) => !roomHidden(k, "folders") && (!skip.has(normPath(k.path)) || k.id === activeId || autoOpen.has(k.id));
  const row = (n, d) => {
    const open = folderOpen.has(n.id) || autoOpen.has(n.id);
    const kids = n.kids.filter(listed); // (an arrow only when something is listed under it)
    const caret = kids.length
      ? `<button class="kb-tree-caret${open ? " is-open" : ""}" data-fold="${n.id}" aria-label="${open ? t("Collapse") : t("Expand")}" aria-expanded="${open}">▸</button>`
      : '<span class="kb-tree-caret"></span>';
    return (
      `<div class="kb-tree-row" style="--d:${d}">${caret}<a href="#/folder/${n.id}" class="${n.id === activeId ? "is-active" : ""}" title="${esc(n.path)}">${esc(n.name)}</a></div>` +
      (open ? kids.map((k) => row(k, d + 1)).join("") : "")
    );
  };
  box.innerHTML = treeData.roots.filter(listed).map((r) => row(r, 0)).join(""); // (the "Folders" place of hidden folders, and menuSkip)
}
// (a hidden folder is in the menu only while its own page is open)
["stash:hidden-changed", "stash:hidden-opened"].forEach((ev) => window.addEventListener(ev, () => renderTree()));

// Saved filters in the menu: Stash's own (scenes, images) and the playlists – one click opens the list with it
async function renderSaved() {
  const box = document.getElementById("savedtree");
  if (!box) return;
  const head = document.querySelector('#rail [data-railgrp="Saved filters"]');
  try {
    const [{ loadPlaylists, linkOf }, { loadStashFilters }] = await Promise.all([import("./playlists.js"), import("./stashfilters.js")]);
    const [pls, sc, im] = await Promise.all([loadPlaylists().catch(() => []), loadStashFilters("scene").catch(() => []), loadStashFilters("image").catch(() => [])]);
    // (Stash's own filters have a pencil: right-click does the same – for touch screens, where there is no hover)
    const row = (href, name, hint, sfId) =>
      `<div class="kb-tree-row" style="--d:0"><span class="kb-tree-caret"></span><a href="${esc(href)}" title="${esc(hint)}"${sfId ? ` data-sfid="${esc(sfId)}" data-sfname="${esc(name)}"` : ""}>${esc(name)}</a>${sfId ? `<button type="button" class="kb-tree-edit" data-sfrename="${esc(sfId)}" data-sfname="${esc(name)}" aria-label="${esc(t("Rename"))}" title="${esc(t("Rename"))}">${icon("edit")}</button>` : ""}</div>`;
    const html =
      pls.map((p) => row(linkOf(p), p.name, t("Playlist"))).join("") +
      sc.map((x) => row(`#/scenes?sf=${encodeURIComponent(x.id)}`, x.name, t("Scenes"), x.id)).join("") +
      im.map((x) => row(`#/images?sf=${encodeURIComponent(x.id)}`, x.name, t("Images"), x.id)).join("");
    if (!box._sfBound) {
      box._sfBound = true;
      box.addEventListener("click", (e) => {
        const b = e.target.closest("[data-sfrename]");
        if (!b) return;
        e.preventDefault();
        renameSaved(b.dataset.sfrename, b.dataset.sfname);
      });
      box.addEventListener("contextmenu", (e) => {
        const a = e.target.closest("[data-sfid]");
        if (!a) return;
        e.preventDefault();
        renameSaved(a.dataset.sfid, a.dataset.sfname);
      });
    }
    box.innerHTML = html;
    box.hidden = !html || railClosed.has("Saved filters");
    if (head) head.style.display = html ? "" : "none";
    markSaved(parseHash());
  } catch (e) {
    if (head) head.style.display = "none";
  }
}
window.addEventListener("stash:playlists-changed", renderSaved);

async function renameSaved(id, old) {
  const { promptDialog, toast } = await import("./ui.js");
  const name = await promptDialog({ title: t("Rename the saved filter"), label: t("Name"), value: old });
  if (!name || !name.trim() || name.trim() === old) return;
  try {
    const { renameStashFilter } = await import("./stashfilters.js");
    await renameStashFilter(id, name.trim());
    toast(t("Renamed"), "ok");
    renderSaved();
  } catch (e) {
    errorToast(e);
  }
}

// The saved filter that is open is lit in the menu (matched by its sf / pl parameter and the list it opens)
function markSaved(r) {
  document.querySelectorAll("#savedtree a").forEach((a) => {
    const [p, qs = ""] = a.getAttribute("href").replace(/^#\//, "").split("?");
    const q = new URLSearchParams(qs);
    const key = q.has("sf") ? "sf" : "pl";
    a.classList.toggle("is-active", p === r.path && !!r.query && r.query[key] === q.get(key));
  });
}

function markRail(r) {
  document.querySelectorAll(".kb-nav a[data-match]").forEach((a) => {
    a.classList.toggle("is-active", new RegExp(a.dataset.match).test(r.path));
  });
  renderTree();
  markSaved(r);
}

export async function refreshCounts() {
  try {
    const s = await stats();
    document.querySelectorAll("[data-count]").forEach((c) => {
      const k = c.dataset.count;
      if (k === "queue") c.textContent = (store.get("queue", []).length || "") + "";
      else if (k === "jobs" || k === "share" || k === "discover") return;
      else c.textContent = s[k] != null ? fmtNum(s[k]) : "";
    });
    const foot = document.getElementById("rail-foot");
    if (foot) foot.textContent = t("{h} h of video, {gb} GB", { h: fmtNum(Math.round(s.scenes_duration / 3600)), gb: fmtNum(Math.round(s.images_size / 1e9 + s.scenes_size / 1e9)) });
  } catch (e) { /* counts are just extras */ }
}

// Menu entries of extension plugins can show a number (count: async () => n)
async function fillExtCounts() {
  const { navItems } = await import("./ext.js");
  for (const n of navItems()) {
    if (!n.count) continue;
    try {
      const v = await Promise.race([Promise.resolve(n.count()), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 4000))]);
      document.querySelectorAll(`[data-xcount="${CSS.escape(n.plugin + ":" + n.id)}"]`).forEach((c) => (c.textContent = v != null && v !== "" ? Number.isFinite(Number(v)) ? fmtNum(Number(v)) : String(v) : ""));
    } catch (e) { /* a number is just an extra */ }
  }
}
window.addEventListener("stash:library-changed", () => fillExtCounts());

export function setQueueCount() {
  const c = document.querySelector('[data-count="queue"]');
  if (c) c.textContent = (store.get("queue", []).length || "") + "";
}

// A dot at "What's new" while there are patch notes you haven't opened yet
export function setNewsDot() {
  const c = document.querySelector('[data-count="news"]');
  if (c) c.classList.toggle("is-dot", store.get("newsSeen", "") !== LATEST);
}

export function setJobCount(n) {
  const c = document.querySelector('[data-count="jobs"]');
  if (c) c.textContent = n ? String(n) : "";
}

// ---------- Media Storm ----------
// Media Storm asks for the current page here (source "current page")
window.StashUIContext = () => {
  const r = parseHash();
  if (r.view === "tag") return { field: "tags", id: r.params.id };
  if (r.view === "gallery") return { field: "galleries", id: r.params.id };
  return null;
};

let stormLoaded = null;
export function openStorm() {
  if (!stormLoaded) {
    stormLoaded = new Promise((resolve, reject) => {
      const css = document.createElement("link");
      css.rel = "stylesheet";
      css.href = "/plugin/mediaStorm/css";
      document.head.appendChild(css);
      const s = document.createElement("script");
      s.src = "/plugin/mediaStorm/javascript";
      s.onload = resolve;
      s.onerror = () => reject(new Error(t("Media Storm is not installed")));
      document.head.appendChild(s);
    });
  }
  stormLoaded
    .then(() => window.MediaStorm && window.MediaStorm.openPanel())
    .catch((e) => errorToast(e, "Media Storm"));
}

// ---------- Start ----------
// (the extension API's go() and play(): a plugin's list becomes the list the player goes on in)
setHost({
  go,
  play(pieces, index) {
    const ctx = (app.context = { kind: "scene", pieces, index });
    go("scene/" + pieces[index].id);
    return ctx;
  },
});

async function init() {
  // a browser that has forgotten its settings gets them back from Stash first (then the page starts again)
  if (!inPane && await import("./autobackup.js").then((m) => m.restoreIfFresh()).catch(() => false)) return;
  import("./display.js").then((m) => m.applyDisplay()); // menu width, studio logo, NSFW blur … (Settings → This interface)
  // Language first: "auto" follows the interface language set in Stash
  let stashLang = "";
  try {
    // with it: the rating system chosen in Stash (stars, half stars … or 0–10)
    const c = (await gql(`query { configuration { interface { language } ui } }`)).configuration;
    stashLang = c.interface.language || "";
    setRatingSystem((c.ui || {}).ratingSystemOptions);
    import("./standings.js").then((m) => m.bestMarkers()).catch(() => {}); // best moments, for the player
    import("./caps.js").then((m) => m.caps()).catch(() => {}); // what this Stash version can do (0.32 features)
    isLarge(); // (the totals – big library or not – decide how much is loaded on its own; not waited for)
    await import("./tiers.js").then((m) => m.ensureTiers()).catch(() => {}); // the tier badges (Versus standings)
  } catch (e) { /* older Stash or no answer – the browser language decides */ }
  await import("./hiddensync.js").then((m) => m.syncHidden()).catch(() => {}); // hidden folders: before anything is listed
  await initLang(stashLang);
  document.getElementById("rail").setAttribute("aria-label", t("Navigation"));
  document.body.insertAdjacentHTML("beforeend", `<button class="kb-btn is-icon kb-menu-btn" id="menu-btn" aria-label="${t("Open navigation")}">${icon("menu")}</button>`);
  // Mobile menu: the button opens it; tapping the dimmed page next to it or Esc closes it
  const appEl = document.getElementById("app");
  appEl.insertAdjacentHTML("beforeend", `<div class="kb-rail-scrim" data-rail-scrim aria-hidden="true"></div>`);
  const setRail = (open) => {
    appEl.classList.toggle("is-rail-open", open);
    $("#menu-btn").setAttribute("aria-expanded", open);
  };
  $("#menu-btn").onclick = () => setRail(!appEl.classList.contains("is-rail-open"));
  appEl.querySelector("[data-rail-scrim]").addEventListener("click", () => setRail(false));
  document.addEventListener("keydown", (e) => e.key === "Escape" && appEl.classList.contains("is-rail-open") && setRail(false));
  renderRail();
  try {
    app.favId = await favoriteTagId(false);
  } catch (e) { /* works without the favorite tag too */ }
  window.addEventListener("hashchange", route);
  // Back to an entry that a page drew again in place (an editor's Save: go(..., true) is a
  // replaceState) changes the address with a popstate and no hashchange, so the old page stayed on screen. Route when
  // the address no longer matches the page that is open
  window.addEventListener("popstate", () => setTimeout(() => {
    const open = app.overlay ? null : app.base && app.base.hash;
    if (open && open !== hashNow() && !parseHash().overlay) route();
  }, 0));
  route();
  import("./jobs.js").then((m) => m.watchJobs()).catch(() => {});
  if (inPane) return; // the page around the panes does the rest
  import("./autobackup.js").then((m) => m.startAutoBackup()).catch(() => {}); // the settings of this browser are copied to Stash
  import("./usage.js").then((m) => m.startUsage()).catch(() => {}); // time spent in Stash UI (Statistics)
  setTimeout(() => import("./shareconn.js").then((m) => m.startBadge()).catch(() => {}), 4000);
setTimeout(() => import("./discoverbadge.js").then((m) => m.startBadge()).catch(() => {}), 6000); // Discover: new releases of the performers you follow (from the Overview) // Sharing: starts the receiver again (if it was used) and shows what is waiting
}

init();
