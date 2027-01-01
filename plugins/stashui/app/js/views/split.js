// Split view: up to four panes, each the whole Stash UI in a frame – browse and play in several places at once.

import { esc, icon, store } from "../ui.js";
import { t } from "../i18n.js";
import { go, setQuery } from "../main.js";
import { stopMini } from "../mini.js";

const MAX = 4;
const MIN_SHARE = 0.2;

export async function render(main, params, query = {}) {
  stopMini();
  const saved = store.get("split", {});
  const asked = [query.a, query.b].filter((p) => typeof p === "string");
  if (asked.length) setQuery({ a: null, b: null }); // (a reload shows what is in the panes then)
  const size = { x: saved.x || 0.5, y: saved.y || 0.5 };
  let stacked = !!saved.stacked; // the first split is top / bottom instead of left / right
  const start = asked.length ? asked.map((path, i) => ({ path, sound: i === 0 })) : (saved.panes || []).slice(0, MAX);
  if (!start.length) start.push({ path: "scenes", sound: true }, { path: "scenes", sound: false });

  document.body.classList.add("kb-splitting");
  main.innerHTML = `
    <div class="kb-split">
      <div class="kb-split-top">
        <b>${t("Split view")}</b>
        <button type="button" class="kb-btn is-ghost" data-dir></button>
        <button type="button" class="kb-btn is-ghost" data-add>${icon("plus")}${t("Add pane")}</button>
        <button type="button" class="kb-btn is-ghost" data-leave>${icon("close")}${t("Close split view")}</button>
      </div>
      <div class="kb-split-grid" data-grid>
        <div class="kb-split-bar is-x" data-drag="x" role="separator" aria-orientation="vertical"></div>
        <div class="kb-split-bar is-y" data-drag="y" role="separator" aria-orientation="horizontal"></div>
      </div>
    </div>`;
  const root = main.querySelector(".kb-split");
  const grid = root.querySelector("[data-grid]");
  const panes = () => [...grid.querySelectorAll(".kb-split-pane")];

  // Where a pane is now (the frame's own address; a start time from a link is used only once)
  const pathOf = (el) => {
    const f = el.querySelector("iframe");
    let hash = "";
    try {
      hash = f.contentWindow.location.hash;
    } catch (e) {}
    const path = hash.replace(/^#\/?/, "").replace(/([?&])t=[^&]*&?/, "$1").replace(/[?&]$/, "");
    return hash ? path : f.dataset.path;
  };
  let gone = false;
  const save = () => {
    if (gone) return;
    store.set("split", { x: size.x, y: size.y, stacked, panes: panes().map((el) => ({ path: pathOf(el), sound: el.querySelector("iframe").dataset.sound === "1" })) });
  };

  // Panes are placed by CSS in the order they are in – they are never moved, that would load them again
  function layout() {
    const list = panes();
    grid.dataset.n = list.length;
    grid.classList.toggle("is-stacked", stacked);
    const dir = root.querySelector("[data-dir]");
    dir.hidden = list.length < 2 || list.length > 3; // (four are a grid either way)
    dir.innerHTML = `${icon(stacked ? "split" : "splitrows")}${stacked ? t("Side by side") : t("Top and bottom")}`;
    grid.style.setProperty("--x", size.x);
    grid.style.setProperty("--y", size.y);
    for (const [name, share] of [["--col", size.x], ["--row", size.y]]) {
      grid.style.setProperty(name + "1", share + "fr");
      grid.style.setProperty(name + "2", 1 - share + "fr");
    }
    list.forEach((el, i) => (el.querySelector("iframe").dataset.first = i === 0 ? "1" : "0"));
    root.querySelector("[data-add]").hidden = list.length >= MAX;
  }

  function paintSound(el) {
    const on = el.querySelector("iframe").dataset.sound === "1";
    const b = el.querySelector("[data-speaker]");
    b.innerHTML = icon(on ? "volume" : "mute");
    b.setAttribute("aria-pressed", on);
  }

  function addPane(path, sound) {
    const el = document.createElement("div");
    el.className = "kb-split-pane";
    el.innerHTML = `
      <div class="kb-split-head">
        <button type="button" class="kb-btn is-icon is-ghost" data-speaker title="${t("Sound of this pane on/off")}" aria-label="${t("Sound of this pane on/off")}"></button>
        <button type="button" class="kb-btn is-icon is-ghost" data-max title="${t("Full width")}" aria-label="${t("Full width")}" aria-pressed="false">${icon("expand")}</button>
        <button type="button" class="kb-btn is-icon is-ghost" data-shut title="${t("Close pane")}" aria-label="${t("Close pane")}">${icon("close")}</button>
      </div>
      <iframe data-pane data-sound="${sound ? 1 : 0}" data-path="${esc(path)}" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen></iframe>`;
    const f = el.querySelector("iframe");
    f.addEventListener("load", () => {
      f.contentWindow.addEventListener("stash:route", () => setTimeout(save, 0));
      save();
    });
    f.addEventListener("kb-pane-sound", () => (paintSound(el), save()));
    f.addEventListener("kb-pane-open", (e) => openBeside(el, e.detail));
    f.src = location.pathname + location.search + "#/" + path;
    grid.appendChild(el);
    paintSound(el);
    layout();
  }

  // Something opened from inside a pane: a new pane if there is room, otherwise the next one
  function openBeside(from, path) {
    const list = panes();
    if (list.length < MAX) addPane(path, false);
    else list[(list.indexOf(from) + 1) % list.length].querySelector("iframe").contentWindow.location.hash = "#/" + path;
    unmax();
  }

  // Lets a pane put its things away (where the video stopped …) before its frame goes
  const leave = (el) => {
    const w = el.querySelector("iframe").contentWindow;
    w && w.kbLeave && w.kbLeave();
  };
  const unmax = () => {
    grid.classList.remove("has-max");
    panes().forEach((el) => {
      el.classList.remove("is-max");
      el.querySelector("[data-max]").setAttribute("aria-pressed", "false");
    });
  };

  root.addEventListener("click", (e) => {
    const el = e.target.closest(".kb-split-pane");
    if (e.target.closest("[data-add]")) {
      unmax();
      addPane("scenes", false);
      return save();
    }
    if (e.target.closest("[data-dir]")) {
      stacked = !stacked;
      unmax();
      layout();
      return save();
    }
    if (e.target.closest("[data-leave]")) return go(pathOf(panes()[0]));
    if (e.target.closest("[data-speaker]")) {
      const f = el.querySelector("iframe");
      f.dataset.sound = f.dataset.sound === "1" ? "0" : "1";
      f.contentWindow.kbPaneSound && f.contentWindow.kbPaneSound();
      paintSound(el);
      return save();
    }
    if (e.target.closest("[data-max]")) {
      const on = !el.classList.contains("is-max");
      unmax();
      el.classList.toggle("is-max", on);
      grid.classList.toggle("has-max", on);
      return el.querySelector("[data-max]").setAttribute("aria-pressed", on);
    }
    if (e.target.closest("[data-shut]")) {
      if (panes().length === 1) return go("");
      leave(el);
      el.remove();
      unmax();
      layout();
      return save();
    }
  });

  // Dragging the lines between the panes
  grid.addEventListener("pointerdown", (e) => {
    const bar = e.target.closest("[data-drag]");
    if (!bar || e.button) return;
    e.preventDefault();
    const key = bar.dataset.drag;
    bar.setPointerCapture(e.pointerId);
    grid.classList.add("is-dragging"); // (the frames would swallow the mouse)
    const move = (ev) => {
      const r = grid.getBoundingClientRect();
      const share = key === "x" ? (ev.clientX - r.left) / r.width : (ev.clientY - r.top) / r.height;
      size[key] = Math.round(Math.max(MIN_SHARE, Math.min(1 - MIN_SHARE, share)) * 1000) / 1000;
      layout();
    };
    const end = () => {
      grid.classList.remove("is-dragging");
      bar.removeEventListener("pointermove", move);
      bar.removeEventListener("lostpointercapture", end);
      save();
    };
    bar.addEventListener("pointermove", move);
    bar.addEventListener("lostpointercapture", end);
  });

  window.addEventListener("pagehide", save);
  start.forEach((p) => addPane(p.path, p.sound));

  return () => {
    save();
    gone = true;
    window.removeEventListener("pagehide", save);
    panes().forEach(leave);
    document.body.classList.remove("kb-splitting");
  };
}
