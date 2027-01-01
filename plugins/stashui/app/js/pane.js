// Split view: what a page needs to know when it runs inside one of the panes, and how things are opened there.
// A pane is the whole Stash UI in a frame (views/split.js), so most of the app doesn't have to care.

const frame = (() => {
  try {
    const f = window.frameElement;
    return f && f.hasAttribute("data-pane") ? f : null;
  } catch (e) {
    return null; // framed by another site
  }
})();

export const inPane = !!frame;
export const firstPane = () => !!frame && frame.dataset.first === "1";
export const paneSound = () => !!frame && frame.dataset.sound === "1";

// The player's mute button, M and volume slider mean this pane's speaker
export function setPaneSound(on) {
  if (!frame || paneSound() === on) return;
  frame.dataset.sound = on ? "1" : "0";
  frame.dispatchEvent(new CustomEvent("kb-pane-sound"));
}

// path in another pane – or, outside split view, split view with `beside` next to it (first: path goes left)
export function openInSplit(path, beside, first) {
  if (frame) return void frame.dispatchEvent(new CustomEvent("kb-pane-open", { detail: path }));
  const [a, b] = first ? [path, beside] : [beside, path];
  location.hash = "#/split?" + new URLSearchParams({ a, b });
}

if (frame) {
  document.documentElement.classList.add("kb-pane");
  // While the speaker is off nothing here is heard: videos, hover previews, whatever starts later
  const hush = (e) => !paneSound() && !e.target.muted && (e.target.muted = true);
  document.addEventListener("play", hush, true);
  document.addEventListener("volumechange", hush, true);
  // The speaker button of the pane's bar (split.js)
  window.kbPaneSound = () => {
    if (paneSound()) document.querySelectorAll("video.kb-video").forEach((v) => (v.muted = false));
    else document.querySelectorAll("video, audio").forEach((m) => (m.muted = true));
  };
}
