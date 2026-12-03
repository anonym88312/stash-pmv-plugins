// Discover, the way the plugin stashDiscover by ufousox007 (https://github.com/k6cc/stash-jav-tools) does it, used with the author's
// permission: the Overview page, and the Discover tab of a performer / studio page. The code lives in js/vendor/stashdiscover/ (his files,
// with the changes listed at their tops); this file only connects it to Stash UI: the language, the plugin backend (stash-box questions
// with the API key Stash has for the box, Jackett, qBittorrent), the plugin settings, the stylesheets, and the pictures of the stash-box
// (Stash's page policy blocks foreign pictures, so they are fetched by the backend – like the covers of the search).

import { runBackend } from "../interactive.js";
import { setPluginConfig } from "../api.js";
import { lang } from "../i18n.js";
import { lazyCovers } from "./perfstats.js";
import { rfLoad, rfApply, rfActive, rfRow } from "./boxfind.js";

const LOCALES = ["ja", "vi", "fr", "es", "de", "pl", "ru", "uk"];

let cssDone = false;
function stylesheet() {
  if (cssDone) return;
  cssDone = true;
  const own = document.querySelector('link[rel="stylesheet"][href*="app.css"]');
  const v = own ? new URL(own.href).search : "";
  for (const f of ["stashdiscover.css", "stashui-compat.css"]) { // his stylesheet, then the Stash classes he leaves to Stash's own
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = "js/vendor/stashdiscover/" + f + v;
    document.head.appendChild(link);
  }
}

// his dialogs that sit on the body: the scene window, the import dialogs, the pop-ups of the Discover page
const OVERLAYS = ".ssd-modal-overlay, .ssd-imp-overlay, .ssd-dp-modal-overlay";

const domain = (host) => String(host || "").split(".").slice(-2).join(".");

// his core (window.SSD) with the connections to Stash UI set; `withPage` also loads the Overview page module and the stylesheets
export async function prepare(withPage, css = withPage) {
  window.__ssdLocale = lang;
  // his texts exist in Chinese and English; the other languages of Stash UI come from our own files (js/vendor/stashdiscover/locales/),
  // a text they don't have shows in English
  const code = String(lang || "en").split("-")[0];
  if (!/^(en|zh)$/.test(code) && LOCALES.includes(code)) {
    window.__ssdStrings = (await import("../vendor/stashdiscover/locales/" + code + ".js").catch(() => ({ default: null }))).default;
  } else window.__ssdStrings = null;
  window.__ssdBackend = (args) => runBackend(args);
  window.__ssdSaveConfig = (key, value) => setPluginConfig("stashui", { [key]: value });
  // the torrent result filters of the Find panel, for the resource search of his scene window too (same saved filters)
  window.__ssdResFilter = { load: rfLoad, apply: rfApply, active: rfActive, row: rfRow };
  if (css) stylesheet();
  await import("../vendor/stashdiscover/ssd.js");
  if (withPage) await import("../vendor/stashdiscover/discover.js");
  return window.SSD;
}

// pictures of the stash-box in `root` (and in his scene window on the body): not loaded by the page (blocked) but handed over by the backend
function watchPictures(root, SSD) {
  let boxes = [];
  SSD.getStashBoxes().then((b) => (boxes = b)).catch(() => {});
  const fetchCover = (img) => {
    const url = img.getAttribute("src") || "";
    if (!/^https?:\/\//i.test(url) || img.dataset.ssdPic) return;
    let h = "";
    try {
      const u = new URL(url);
      if (u.origin === location.origin) return;
      h = u.hostname;
    } catch (e) {
      return;
    }
    const box = boxes.find((b) => {
      try {
        return domain(new URL(b.endpoint).hostname) === domain(h);
      } catch (e) {
        return false;
      }
    });
    if (!box) return;
    img.dataset.ssdPic = "1";
    img.removeAttribute("src");
    img.dataset.cover = url;
    lazyCovers(img.parentElement, box.endpoint, null);
    // his onerror hides the picture when the page can't load it – it is on its way through the backend instead
    img.style.visibility = "";
  };
  const scan = (node) => {
    if (node.nodeType !== 1) return;
    if (node.tagName === "IMG") fetchCover(node);
    else node.querySelectorAll && node.querySelectorAll("img[src]").forEach(fetchCover);
  };
  const opts = { childList: true, subtree: true, attributes: true, attributeFilter: ["src"] };
  const mo = new MutationObserver((list) => {
    for (const m of list) {
      if (m.type === "attributes") scan(m.target);
      else m.addedNodes.forEach(scan);
    }
  });
  mo.observe(root, opts);
  scan(root);
  // pictures in the scene window (it sits on the body, not in the page)
  const mo2 = new MutationObserver((list) => {
    for (const m of list) m.addedNodes.forEach((n) => n.nodeType === 1 && (n.matches(OVERLAYS) || n.querySelector(OVERLAYS)) && (scan(n), mo.observe(n, opts)));
  });
  mo2.observe(document.body, { childList: true });
  return () => {
    mo.disconnect();
    mo2.disconnect();
    document.querySelectorAll(OVERLAYS + ", .ssd-performer-card, .hover-popover-content, .ssd-test-overlay").forEach((n) => n.remove());
  };
}

export async function mountOverview(host) {
  const SSD = await prepare(true);
  const root = document.createElement("div");
  root.className = "ssd-dp-page";
  host.appendChild(root);
  const stopPictures = watchPictures(root, SSD);
  const off = SSD.discoverMount(root);
  return () => {
    stopPictures();
    try {
      off && off();
    } catch (e) {
      /* the page is gone anyway */
    }
    root.remove();
  };
}

// the Discover tab of a performer / studio page (kind = "performer" | "studio"), in the panel `host`
export async function mountEntityTab(host, kind, id) {
  const SSD = await prepare(false, true);
  const root = document.createElement("div");
  root.className = "ssd-dp-page ssd-dp-entity";
  host.appendChild(root);
  const stopPictures = watchPictures(root, SSD);
  const off = SSD.mountEntityTab(root, kind, id);
  return () => {
    stopPictures();
    try {
      off && off();
    } catch (e) {
      /* the page is gone anyway */
    }
    root.remove();
  };
}
