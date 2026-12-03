// the places a hidden folder can be hidden from (hidden.js PLACES), with their names – the
// checkboxes of "Hide this folder" (views/folder.js) and the list in Settings → Hidden folders (views/setblocks.js).
// Grouped like the menu.

import { t } from "./i18n.js";
import { PLACE_KEYS } from "./hidden.js";

export const PLACE_GROUPS = [
  ["Start", [["home", "Start page"], ["foryou", "For you"], ["search", "Search"]]],
  ["Library", [["scenes", "Scenes"], ["images", "Images"], ["galleries", "Galleries"], ["videofolders", "Video folders"], ["studios", "Studios"], ["groups", "Groups"], ["performers", "Performers"], ["tags", "Tags"], ["folders", "Folders (the list, the menu, other folders)"]]],
  ["Watch", [["queue", "Queue"], ["playlists", "Playlists"], ["interactive", "Interactive"], ["markers", "Markers"], ["history", "History"], ["versus", "Versus"], ["editor", "Editor"]]],
  ["Manage", [["stats", "Statistics"], ["duplicates", "Duplicates"], ["tagger", "Scene tagger"], ["sharing", "Sharing"]]],
  ["Other", [["plugins", "Other plugins (PMV Generator, Media Storm, RedTok)"], ["other", "Every other page"]]],
];
const LABEL = new Map(PLACE_GROUPS.flatMap(([, list]) => list));

// every place this entry is hidden from (an entry without `from` is hidden everywhere)
export const placesOf = (x) => (Array.isArray(x.from) ? PLACE_KEYS.filter((k) => x.from.includes(k)) : PLACE_KEYS.slice());

// "Everywhere", "Scenes", "Scenes and Search", "Scenes, Search and History", or "7 places"
export function whereText(x) {
  const on = placesOf(x);
  if (on.length === PLACE_KEYS.length) return t("Everywhere");
  if (!on.length) return t("Nowhere");
  const names = on.map((k) => t(LABEL.get(k) || k).replace(/ \(.*\)$/, ""));
  if (names.length > 3) return t("{n} places", { n: names.length });
  return names.length === 1 ? names[0] : t("{list} and {last}", { list: names.slice(0, -1).join(", "), last: names[names.length - 1] });
}
