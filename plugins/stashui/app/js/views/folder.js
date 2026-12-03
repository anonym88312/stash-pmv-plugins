// Folders as rooms: overview of the top folders and single rooms with subfolders and items.

import { esc, icon, plural, errorToast, folderMode, toast, mountOverlay, store } from "../ui.js"; // (mountOverlay, store – the hide and menu dialogs)
import { t } from "../i18n.js";
import { loadFolders, findItems, folderLevelCounts } from "../api.js";
import { mediaBrowser } from "./media.js";
import { openFolder, roomHidden, hiddenEntryOf, hiddenItems, hiddenState, hiddenNames, normPath, shownKids, PLACE_KEYS } from "../hidden.js";
import { saveHidden } from "../hiddensync.js";
import { PLACE_GROUPS, placesOf, whereText } from "../hideplaces.js";

// "12 videos and 3 images, plus 2 subfolders" – only "2 subfolders" when the folder holds nothing of its own
function roomLine(videos, images, subfolders) {
  const own = [videos ? plural(videos, "video", "videos") : "", images ? plural(images, "image", "images") : ""].filter(Boolean).join(t(" and "));
  if (!subfolders) return own;
  const what = plural(subfolders, "subfolder", "subfolders");
  return own ? own + t(", plus {what}", { what }) : what;
}

// ─── which folders show in the menu ───
// "In the menu" on a folder's page picks which of its subfolders the menu lists (on the Folders page: the top folders).
// Kept in this browser as the paths left out (menuSkip), so a new folder shows up by default; main.js draws the menu.
function menuDialog(title, nodes) {
  const skip = new Set(store.get("menuSkip", []));
  const wrap = document.createElement("div");
  wrap.innerHTML = `
    <div class="kb-scrim kb-dialog-scrim"></div>
    <div class="kb-dialog kb-hidedlg kb-menudlg" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <h2>${esc(title)}</h2>
      <p>${esc(t("Ticked folders are listed in the menu. A folder you are in shows there anyway."))}</p>
      <div class="kb-hidedlg-all"><button type="button" class="kb-btn is-ghost" data-all>${t("All")}</button><button type="button" class="kb-btn is-ghost" data-none>${t("None")}</button>${nodes.length > 12 ? `<input class="kb-field" type="search" data-mfind placeholder="${esc(t("Search folders"))}">` : ""}</div>
      <div class="kb-menudlg-list">${nodes.map((n) => `<label class="kb-chk"><input type="checkbox" data-mpath="${esc(normPath(n.path))}"${skip.has(normPath(n.path)) ? "" : " checked"}> ${esc(n.name)}</label>`).join("")}</div>
      <div class="kb-actions">
        <button type="button" class="kb-btn" data-no>${t("Cancel")}</button>
        <button type="button" class="kb-btn is-primary" data-yes>${t("Save")}</button>
      </div>
    </div>`;
  mountOverlay(wrap);
  const boxes = [...wrap.querySelectorAll("[data-mpath]")];
  const close = () => {
    wrap.remove();
    document.removeEventListener("keydown", onKey, true);
  };
  const onKey = (e) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      close();
    }
  };
  document.addEventListener("keydown", onKey, true);
  const shownBoxes = () => boxes.filter((b) => !b.closest("label").hidden);
  wrap.querySelector("[data-all]").onclick = () => shownBoxes().forEach((b) => (b.checked = true));
  wrap.querySelector("[data-none]").onclick = () => shownBoxes().forEach((b) => (b.checked = false));
  const find = wrap.querySelector("[data-mfind]");
  if (find) find.oninput = () => boxes.forEach((b) => (b.closest("label").hidden = !b.closest("label").textContent.toLowerCase().includes(find.value.trim().toLowerCase())));
  wrap.querySelector("[data-no]").onclick = close;
  wrap.querySelector(".kb-scrim").onclick = close;
  wrap.querySelector("[data-yes]").onclick = () => {
    boxes.forEach((b) => (b.checked ? skip.delete(b.dataset.mpath) : skip.add(b.dataset.mpath)));
    store.set("menuSkip", [...skip]);
    window.dispatchEvent(new Event("stash:menu-folders"));
    close();
    const out = boxes.filter((b) => !b.checked).length;
    toast(out ? t("{n} of them left out of the menu", { n: out }) : t("All of them are in the menu"));
  };
  wrap.querySelector("[data-yes]").focus();
}
const menuBtn = () => `<button type="button" class="kb-btn is-ghost" data-menupick title="${esc(t("Choose which folders the menu lists"))}">${icon("menu")}<span>${t("In the menu")}</span></button>`;

// ─── Hide this folder → where ───
// A checkbox per place (hideplaces.js: the pages of the menu, other plugins, every other page), All / None. Hidden
// everywhere, an entry keeps no list of places, so pages added later are covered too. Resolves null (Cancel),
// { show: true } (show it everywhere again) or { from: [places] | null (everywhere) }.
function hideDialog(node, entry) {
  return new Promise((resolve) => {
    const on = new Set(entry ? placesOf(entry) : PLACE_KEYS);
    const wrap = document.createElement("div");
    wrap.innerHTML = `
      <div class="kb-scrim kb-dialog-scrim"></div>
      <div class="kb-dialog kb-hidedlg" role="dialog" aria-modal="true" aria-label="${esc(t("Hide this folder"))}">
        <h2>${esc(entry ? t("Where “{name}” is hidden", { name: node.name }) : t("Hide “{name}”?", { name: node.name }))}</h2>
        <p>${esc(t("Tick the places where what's in it (and in its subfolders) shouldn't show up. It always shows on its own page; a scene or picture opened from a page counts as that page."))}</p>
        <div class="kb-hidedlg-all"><button type="button" class="kb-btn is-ghost" data-all>${t("All")}</button><button type="button" class="kb-btn is-ghost" data-none>${t("None")}</button></div>
        ${PLACE_GROUPS.map(([g, list]) => `<div class="kb-hidedlg-group"><b>${esc(t(g))}</b><div class="kb-idsrc">${list.map(([k, l]) => `<label class="kb-chk"><input type="checkbox" data-place="${k}"${on.has(k) ? " checked" : ""}> ${esc(t(l))}</label>`).join("")}</div></div>`).join("")}
        <div class="kb-actions">
          ${entry ? `<button type="button" class="kb-btn is-ghost" data-show>${t("Show it everywhere")}</button>` : ""}
          <button type="button" class="kb-btn" data-no>${t("Cancel")}</button>
          <button type="button" class="kb-btn is-primary" data-yes></button>
        </div>
      </div>`;
    mountOverlay(wrap);
    const boxes = [...wrap.querySelectorAll("[data-place]")];
    const yes = wrap.querySelector("[data-yes]");
    const picked = () => boxes.filter((b) => b.checked).map((b) => b.dataset.place);
    const sync = () => {
      const n = picked().length;
      yes.disabled = !n && !entry;
      yes.textContent = !n && entry ? t("Show it everywhere") : entry ? t("Save") : t("Hide it");
    };
    const done = (v) => {
      wrap.remove();
      document.removeEventListener("keydown", onKey, true);
      resolve(v);
    };
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        done(null);
      }
    };
    document.addEventListener("keydown", onKey, true);
    wrap.addEventListener("change", sync);
    wrap.querySelector("[data-all]").onclick = () => {
      boxes.forEach((b) => (b.checked = true));
      sync();
    };
    wrap.querySelector("[data-none]").onclick = () => {
      boxes.forEach((b) => (b.checked = false));
      sync();
    };
    wrap.querySelector("[data-no]").onclick = () => done(null);
    wrap.querySelector(".kb-scrim").onclick = () => done(null);
    if (entry) wrap.querySelector("[data-show]").onclick = () => done({ show: true });
    yes.onclick = () => {
      const from = picked();
      done(from.length ? { from: from.length === PLACE_KEYS.length ? null : from } : { show: true });
    };
    sync();
    yes.focus();
  });
}

// Up to three cover images for a room (images first, otherwise scene screenshots)
const coverCache = new Map();
window.addEventListener("stash:library-changed", () => coverCache.clear());
window.addEventListener("stash:hidden-opened", () => coverCache.clear()); // (what was asked while a folder was open mustn't show up later)
window.addEventListener("stash:hidden-changed", () => coverCache.clear());
export function roomCovers(id) {
  if (coverCache.has(id)) return coverCache.get(id);
  const ff = { files_filter: { parent_folder: { value: [id], modifier: "INCLUDES", depth: -1 } } };
  const p = (async () => {
    const imgs = await findItems("image", { per_page: 3, sort: "random_" + id }, ff).catch(() => ({ items: [] }));
    let urls = imgs.items.map((x) => x.paths.thumbnail).filter(Boolean);
    if (urls.length < 3) {
      const sc = await findItems("scene", { per_page: 3 - urls.length, sort: "random_" + id }, ff).catch(() => ({ items: [] }));
      urls = urls.concat(sc.items.map((x) => x.paths.screenshot).filter(Boolean));
    }
    return urls;
  })();
  coverCache.set(id, p);
  return p;
}

export function roomsHtml(nodes) {
  return `<div class="kb-rooms">${nodes
    .map(
      (n) => `<a class="kb-room${roomHidden(n) ? " is-hidden" : ""}" href="#/folder/${n.id}" data-room="${n.id}">
        <div class="kb-room-art"></div>
        <b>${esc(n.name)}</b>
        <small data-rc>${roomHidden(n) ? t("Hidden") : [n.tvid ? plural(n.tvid, "video", "videos") : "", n.timg ? plural(n.timg, "image", "images") : "", shownKids(n).length ? plural(shownKids(n).length, "subfolder", "subfolders") : ""].filter(Boolean).join(t(", "))}</small>
      </a>`
    )
    .join("")}</div>`;
}

// Big library: the folders weren't counted up front – count the ones on screen now (per level, two cheap queries each),
// and write the numbers in. Returns a cancel function.
export function fillRoomCounts(root, tree, signal) {
  if (!tree.unc) return () => {};
  const rooms = [...root.querySelectorAll("[data-room]")];
  const done = (id, c) => {
    const n = tree.nodes.get(id);
    if (!n) return;
    n.tvid = c[0];
    n.timg = c[1];
    const el = root.querySelector(`[data-room="${id}"] [data-rc]`);
    if (el && !roomHidden(n)) el.textContent = [c[0] ? plural(c[0], "video", "videos") : "", c[1] ? plural(c[1], "image", "images") : "", shownKids(n).length ? plural(shownKids(n).length, "subfolder", "subfolders") : ""].filter(Boolean).join(t(", "));
  };
  const ids = rooms.map((r) => r.dataset.room);
  const ctl = new AbortController();
  if (signal) signal.addEventListener("abort", () => ctl.abort());
  // a few at a time, top to bottom, so the first numbers show up quickly
  (async () => {
    for (let i = 0; i < ids.length && !ctl.signal.aborted; i += 6) {
      const part = ids.slice(i, i + 6);
      try {
        const m = await folderLevelCounts(part, { signal: ctl.signal });
        part.forEach((id) => m.has(id) && done(id, m.get(id)));
      } catch (e) {
        return;
      }
    }
  })();
  return () => ctl.abort();
}

export function fillRoomCovers(root) {
  const io = new IntersectionObserver((entries) => {
    entries.forEach(async (e) => {
      if (!e.isIntersecting) return;
      io.unobserve(e.target);
      const art = e.target.querySelector(".kb-room-art");
      const urls = await roomCovers(e.target.dataset.room);
      art.innerHTML = urls.map((u) => `<img alt="" loading="lazy" src="${esc(u)}">`).join("");
      if (urls.length === 1) art.style.gridTemplateColumns = "1fr";
    });
  }, { rootMargin: "300px" });
  root.querySelectorAll("[data-room]:not(.is-hidden)").forEach((r) => io.observe(r)); // (a hidden folder shows no pictures)
  return () => io.disconnect();
}

export async function render(main, params, query) {
  // Folder loading switched off: nothing is loaded unless asked for (in this tab)
  if (folderMode() === "off" && !sessionStorage.getItem("stashui.foldersOnce")) {
    main.innerHTML = `<div class="kb-empty"><b>${t("Folder loading is switched off")}</b>
      <p>${t("Counting folders reads the whole library, which can take very long on big libraries. Switch it back on under Settings → General.")}</p>
      <p><button class="kb-btn is-primary" data-loadonce>${t("Load anyway")}</button> <a class="kb-btn" href="#/settings/large?find=${encodeURIComponent(t("Folder loading"))}">${t("Settings")}</a></p></div>`;
    main.querySelector("[data-loadonce]").onclick = () => {
      sessionStorage.setItem("stashui.foldersOnce", "1");
      render(main, params, query);
    };
    return;
  }
  let tree;
  // Counting the folders reads the whole library once – on a big library that takes minutes: it says so and can be cancelled
  const ctl = new AbortController();
  const slow = setTimeout(() => {
    main.innerHTML = `<div class="kb-empty"><b>${t("Counting your folders …")}</b><p>${t("This reads the whole library once and can take several minutes on a big library. The result is kept, so it only takes this long the first time (and after a scan).")}</p><button class="kb-btn" data-cancelload>${t("Cancel")}</button></div>`;
    main.querySelector("[data-cancelload]").onclick = () => ctl.abort();
  }, 2500);
  try {
    tree = await loadFolders(false, { user: true, signal: ctl.signal });
  } catch (e) {
    clearTimeout(slow);
    if (e && e.name === "AbortError") {
      main.innerHTML = `<div class="kb-empty"><b>${t("Cancelled")}</b><p>${t("The folders weren't loaded.")}</p><button class="kb-btn is-primary" data-again>${t("Try again")}</button></div>`;
      main.querySelector("[data-again]").onclick = () => render(main, params, query);
      return;
    }
    errorToast(e, "Folders");
    throw e;
  }
  clearTimeout(slow);

  if (!params.id) {
    const top = tree.roots.length === 1 && tree.roots[0].kids.length ? tree.roots[0].kids : tree.roots;
    main.innerHTML = `
      <header class="kb-head"><div class="kb-head-title">
        <h1 class="kb-h1">${t("Folders")}</h1>
        <p class="kb-sub">${t("Your library by folder. Empty folders are hidden.")}</p>
      </div><div class="kb-head-tools">${menuBtn()}</div></header>
      ${roomsHtml(top.filter((n) => hiddenNames() || !roomHidden(n)))}`;
    // ("In the menu" for the folders the menu lists at the top – the same ones, or the one top folder's)
    main.querySelector("[data-menupick]").onclick = () => menuDialog(t("Folders in the menu"), tree.roots.length === 1 ? [tree.roots[0], ...tree.roots[0].kids] : tree.roots);
    const stopCounts = fillRoomCounts(main, tree);
    const stopCov = fillRoomCovers(main);
    return () => {
      stopCounts();
      stopCov();
    };
  }

  const node = tree.nodes.get(params.id);
  if (!node) {
    main.innerHTML = `<div class="kb-empty"><b>${t("This folder no longer exists")}</b><p>${t("It may have been moved or is empty.")}</p><a class="kb-btn" href="#/folders">${t("All folders")}</a></div>`;
    return;
  }
  openFolder(node.path); // a hidden folder shows what's in it while its page is open
  // Breadcrumbs
  const chain = [];
  for (let n = node; n; n = n.parent && tree.nodes.get(n.parent)) chain.unshift(n);
  const deep = query.deep === "1";
  const kinds = [];
  if (node.tvid || tree.unc) kinds.push("scene"); // (a big library isn't counted: both kinds are offered)
  if (node.timg || tree.unc) kinds.push("image");
  kinds.push("gallery");
  if ((node.tvid && node.timg) || tree.unc) kinds.push("both"); // videos and pictures in one list
  const initial = (deep ? node.tvid >= node.timg : node.vid >= node.img) && node.tvid ? "scene" : node.timg ? "image" : "scene";

  main.innerHTML = `
    <header class="kb-head">
      <div class="kb-head-title">
        <nav class="kb-crumbs" aria-label="${t("Path")}"><span><a href="#/folders">${t("Folders")}</a></span>${chain
          .slice(0, -1)
          .map((n) => `<span><a href="#/folder/${n.id}">${esc(n.name)}</a></span>`)
          .join("")}</nav>
        <h1 class="kb-h1">${esc(node.name)}</h1>
        <p class="kb-sub">${roomLine(node.tvid, node.timg, shownKids(node).length)}</p>
      </div>
      <div class="kb-head-tools">
        <span data-hidebox></span>
        ${node.kids.length ? menuBtn() : ""}
        ${node.kids.length ? `<label class="kb-switch" title="${t("Also show content from subfolders")}"><input type="checkbox" data-deep${deep ? " checked" : ""}><i></i><span class="kb-lab-t">${t("Include subfolders")}</span></label>` : ""}
      </div>
    </header>
    ${shownKids(node).length ? `<h2 class="kb-h2">${t("Subfolders")}</h2>${roomsHtml(shownKids(node))}<h2 class="kb-h2">${t("In this folder")}</h2>` : ""}
    <section data-browser></section>`;

  // Hide this folder / where it is hidden (a choice of places, hideDialog above)
  const hideBox = main.querySelector("[data-hidebox]");
  const paintHide = () => {
    const own = hiddenItems().find((x) => normPath(x.path) === normPath(node.path));
    const up = !own && hiddenEntryOf(node.path);
    const upAll = up && placesOf(up).length === PLACE_KEYS.length;
    const hideBtn = `<button class="kb-btn" data-hide="on" title="${esc(t("Choose where its content shouldn't show up"))}">${icon("eyeoff")}<span>${t("Hide this folder")}</span></button>`;
    hideBox.innerHTML = own
      ? `<button class="kb-btn is-ghost" data-hide="edit" title="${esc(t("Change where it is hidden, or show it again"))}">${icon("eyeoff")}<span>${esc(placesOf(own).length === PLACE_KEYS.length ? t("Hidden everywhere") : t("Hidden: {where}", { where: whereText(own) }))}</span></button>`
      : up
      ? `<span class="kb-hint" title="${esc(up.path)}">${icon("eyeoff")} ${esc(upAll ? t("Hidden with {name}", { name: up.name }) : t("Hidden with {name}: {where}", { name: up.name, where: whereText(up) }))}</span>${upAll ? "" : " " + hideBtn}`
      : hideBtn;
  };
  paintHide();
  hideBox.onclick = async (e) => {
    const b = e.target.closest("[data-hide]");
    if (!b) return;
    const own = hiddenItems().find((x) => normPath(x.path) === normPath(node.path));
    const r = await hideDialog(node, own);
    if (!r) return;
    try {
      const others = hiddenItems().filter((x) => normPath(x.path) !== normPath(node.path));
      if (r.show) {
        await saveHidden({ items: others, names: hiddenState().names });
        toast(t("Shown on all pages again."));
      } else {
        const entry = { id: node.id, path: node.path, name: node.name };
        if (r.from) entry.from = r.from;
        await saveHidden({ items: [...others, entry], names: hiddenState().names });
        openFolder(node.path); // (this page keeps showing it)
        toast(r.from ? t("Hidden: {where}. It always shows when you open this folder.", { where: whereText(entry) }) : t("Hidden. It only shows when you open this folder."));
      }
    } catch (err) {
      errorToast(err, "Hidden folders");
    }
    paintHide();
  };

  const mp = main.querySelector("[data-menupick]"); // (which subfolders the menu lists)
  if (mp) mp.onclick = () => menuDialog(t("Subfolders of “{name}” in the menu", { name: node.name }), node.kids);
  const stopCovers = fillRoomCovers(main);
  const stopCounts = fillRoomCounts(main, tree);
  if (tree.unc) {
    // the folder's own numbers (not counted up front on a big library)
    folderLevelCounts([node.id]).then((m) => {
      const c = m.get(node.id);
      const sub = main.querySelector(".kb-sub");
      if (!c || !sub) return;
      sub.textContent = roomLine(c[0], c[1], shownKids(node).length);
    }).catch(() => {});
  }
  const depth = deep ? -1 : 0;
  const b = mediaBrowser(main.querySelector("[data-browser]"), {
    kinds,
    initialKind: initial,
    query,
    page: "folder",
    params: { id: node.id },
    defaults: { scene: { sort: "path", dir: "ASC" }, image: { sort: "path", dir: "ASC" }, gallery: { sort: "path", dir: "ASC" } },
    base: (k) => ({
      filter:
        k === "gallery"
          ? { parent_folder: { value: [node.id], modifier: "INCLUDES", depth } }
          : { files_filter: { parent_folder: { value: [node.id], modifier: "INCLUDES", depth } } },
    }),
  });
  const deepBox = main.querySelector("[data-deep]");
  if (deepBox)
    deepBox.onchange = () => {
      const q = new URLSearchParams(location.hash.split("?")[1] || "");
      if (deepBox.checked) q.set("deep", "1");
      else q.delete("deep");
      location.hash = `#/folder/${node.id}${q.toString() ? "?" + q : ""}`;
    };
  return () => {
    stopCovers();
    stopCounts();
    b.destroy();
  };
}
