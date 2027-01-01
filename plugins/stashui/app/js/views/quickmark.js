// B in the player: the marker is saved at once, and this small bar over the video changes its tag while it keeps playing.
// A number picks one of the most used marker tags, Enter searches, Shift+number locks a tag so later markers get it straight away.

import { esc, icon, errorToast, store, fmtDuration } from "../ui.js";
import { t } from "../i18n.js";
import { gql } from "../api.js";
import { recentTags, rememberTags } from "../markeredit.js";
import { tagPicker, tagsCache } from "./tagpicker.js";

const LOCK = "markerLock"; // { id, name } or null
const STAYS = 6000; // ms until an untouched bar goes away

export const lockedTag = () => store.get(LOCK, null);
export const unlockTag = () => store.set(LOCK, null);

// The quick picks: the marker tags used most, fetched ahead so the bar has them at once. "Highlight" is left out (it's
// what a marker gets anyway); a library with hardly any markers yet is filled up with the tags picked last.
let top = null;
export async function loadQuickTags() {
  try {
    const d = await gql(`query { findTags(filter: { per_page: 7, sort: "scene_markers_count", direction: DESC }) { tags { id name scene_marker_count } } }`);
    top = d.findTags.tags.filter((x) => x.scene_marker_count > 0 && x.name !== "Highlight").slice(0, 6);
  } catch (e) {
    console.warn("quick tags", e); // (the bar still has its search)
    top = top || [];
  }
}
function quickTags() {
  const fill = recentTags().filter((r) => r.name !== "Highlight" && !top.some((x) => x.id === r.id));
  return [...top, ...fill.slice(0, Math.max(0, 3 - top.length))];
}

const tenths = (s) => {
  const n = Math.round(s * 10);
  return fmtDuration(Math.floor(n / 10)) + "." + (n % 10);
};

// While B is held: where the part starts. Returns remove().
export function showMarking(host, at) {
  const el = document.createElement("div");
  el.className = "kb-qmark is-rec";
  el.textContent = "● " + t("Marking from {time}", { time: fmtDuration(at) });
  host.appendChild(el);
  return () => el.remove();
}

// marker: a promise of the new marker (the bar is there at once, so a quick number key can't end up as a star rating).
// onChange(marker): after its tag changed. say(note): a short notice on the picture. Returns { key(e), close() }.
export function openQuickMark({ host, back, at, end, scene, marker, now, duration, onChange, onMoved, say, onClose }) {
  const lock = lockedTag();
  let tags = null; // null until the most used ones are here
  let current = null; // the marker as Stash has it
  const arrow = (key, dir, name, label) => `<button type="button" class="kb-qmark-step" data-step="${key}" data-dir="${dir}" title="${esc(label)}" aria-label="${esc(label)}">${icon(name)}</button>`;
  const timeBox = (key) =>
    `<span class="kb-qmark-time">${arrow(key, -1, "back", t("Earlier"))}<b data-time="${key}">${tenths(key === "seconds" ? at : end)}</b>${arrow(key, 1, "fwd", t("Later"))}<button type="button" class="kb-qmark-here" data-here="${key}" title="${esc(t("Set to where the video is now"))}">${t("Here")}</button></span>`;
  const time = timeBox("seconds") + (end != null ? "–" + timeBox("end_seconds") : "");
  const el = document.createElement("div");
  el.className = "kb-qmark";
  el.setAttribute("role", "toolbar");
  const lockTip = esc(t("Lock this tag (Shift+number)"));
  const paint = () => {
    el.querySelector("[data-tags]").innerHTML = tags
      .map((x, i) => `<span class="kb-qmark-tag"><button type="button" class="kb-chip" data-pick="${i}"><kbd>${i + 1}</kbd>${esc(x.name)}</button><button type="button" class="kb-chip" data-lock="${i}" title="${lockTip}" aria-label="${lockTip}">${icon("lock")}</button></span>`)
      .join("");
  };
  el.innerHTML = lock
    ? `${time}<span class="kb-chip is-on">${icon("lock")}${esc(lock.name)}</span><button type="button" class="kb-btn is-ghost" data-unlock><kbd>0</kbd>${t("Unlock")}</button>`
    : `${time}<span data-tags></span><button type="button" class="kb-btn is-ghost" data-search>${icon("search")}${t("Search")}<kbd>Enter</kbd></button><div class="kb-tagpick" data-find hidden></div>`;
  host.appendChild(el);
  // loaded before Enter: a name typed while the list is still coming wouldn't be highlighted, and Enter would do nothing
  if (!lock) tagsCache().catch(() => {});

  let timer = 0;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    el.remove();
    onClose && onClose();
    // (the start moved: what was made for the old moment is made again)
    last.then(() => current && current.seconds !== at && onMoved && onMoved(current));
  };
  const wait = () => {
    clearTimeout(timer);
    // (moving the pointer over it starts the time again; it stays while the mouse rests on it or a tag is being typed)
    const busy = () => (el.matches(":hover") && matchMedia("(hover: hover)").matches) || (el.contains(document.activeElement) && document.activeElement.matches("input"));
    timer = setTimeout(() => (busy() ? wait() : close()), STAYS);
  };
  el.addEventListener("pointermove", wait);
  wait();

  if (!lock) {
    const show = () => {
      tags = quickTags();
      paint();
    };
    if (top) show();
    else loadQuickTags().then(show);
    loadQuickTags(); // (counts change: fresh ones for the next time)
  }

  // One change after the other (the arrows can be pressed faster than Stash answers), each on top of the one before
  let last = marker.then((m) => (current = m));
  function save(patch) {
    const done = last.then(async () => {
      const m = current;
      if (!m) return false; // (it couldn't be saved – already reported)
      try {
        const next = Object.assign({ seconds: m.seconds, end_seconds: m.end_seconds, tag: m.primary_tag.id }, patch);
        const input = { id: m.id, scene_id: scene, title: m.title || "", seconds: next.seconds, primary_tag_id: next.tag, tag_ids: (m.tags || []).map((x) => x.id).filter((id) => id !== next.tag) };
        if (next.end_seconds != null) input.end_seconds = next.end_seconds;
        const d = await gql(`mutation($i: SceneMarkerUpdateInput!) { sceneMarkerUpdate(input: $i) { id title seconds end_seconds primary_tag { id name } tags { id name } } }`, { i: input });
        current = Object.assign({}, m, d.sceneMarkerUpdate);
        onChange(current);
        return true;
      } catch (e) {
        errorToast(e, "Marker");
        return false;
      }
    });
    last = done;
    return done;
  }

  async function pick(tag, keep) {
    close();
    if (!(await save({ tag: tag.id }))) return;
    if (keep) store.set(LOCK, { id: tag.id, name: tag.name });
    rememberTags([{ id: tag.id, name: tag.name }]);
    say((keep ? "🔒 " : "● ") + tag.name);
  }

  // The start (and the end of a part): a tenth earlier or later, or where the video is now
  const times = { seconds: at, end_seconds: end };
  const paintTimes = () => el.querySelectorAll("[data-time]").forEach((b) => (b.textContent = tenths(times[b.dataset.time])));
  async function setTime(key, value) {
    value = Math.round(Math.max(0, Math.min(value, duration() || value)) * 1000) / 1000;
    const next = Object.assign({}, times, { [key]: value });
    if (next.end_seconds != null && next.end_seconds <= next.seconds) return say(t("The end must be after the start"));
    times[key] = value;
    paintTimes();
    if (await save({ [key]: value })) return;
    if (current) times[key] = current[key]; // (not saved: show what Stash has)
    paintTimes();
  }
  const unlock = () => {
    unlockTag();
    close();
    say(t("Tag unlocked"));
  };

  function search() {
    const box = el.querySelector("[data-find]");
    if (!box) return;
    if (!el.classList.contains("is-search")) {
      el.classList.add("is-search");
      box.hidden = false;
      const picker = tagPicker(box, { allowCreate: true, browse: false, placeholder: t("Search or create a tag"), recent: recentTags, onChange: () => picker.picked[0] && pick(picker.picked[0]) });
    }
    box.querySelector("input").focus();
  }

  // the video under the bar must not take these as play / pause or a swipe
  ["pointerdown", "click", "dblclick", "wheel"].forEach((ev) => el.addEventListener(ev, (e) => e.stopPropagation()));
  el.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b || b.closest("[data-find]")) return;
    back.focus(); // (else Space would press this button again)
    wait();
    if (b.dataset.step != null) return void setTime(b.dataset.step, times[b.dataset.step] + Number(b.dataset.dir) * 0.1);
    if (b.dataset.here != null) return void setTime(b.dataset.here, now());
    if (b.dataset.pick != null) pick(tags[Number(b.dataset.pick)]);
    else if (b.dataset.lock != null) pick(tags[Number(b.dataset.lock)], true);
    else if (b.dataset.search != null) search();
    else if (b.dataset.unlock != null) unlock();
  });
  el.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    close();
    back.focus();
  });

  return {
    close,
    // true: the key was for the bar, not for the player
    key(e) {
      const digit = /^(?:Digit|Numpad)(\d)$/.exec(e.code); // (by key, not character: Shift+1 is "!")
      if (e.key === "Escape") close();
      else if (lock) {
        if (!digit || digit[1] !== "0") return false;
        unlock();
      } else if (e.key === "Enter" && !(e.target.closest && e.target.closest("button, a"))) search();
      else if (digit && !tags) return true; // (not here yet: better nothing than a star rating)
      else if (digit && tags[digit[1] - 1]) pick(tags[digit[1] - 1], e.shiftKey);
      else return false;
      return true;
    },
  };
}
