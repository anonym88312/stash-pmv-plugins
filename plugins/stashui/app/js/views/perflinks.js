// the performer page's "Link them" hint (views/performer.js, offerLinks) for other pages –
// the performer tagger shows it in a row after a save. Scenes, images and galleries that carry one of the performer's
// tags, or lie in a folder named like the performer (name, alias or one of their tags), but aren't linked to them.
// Same queries, the same "Not this folder / tag" memory (store perfTagLinkHidden) as the performer page.

import { store } from "../ui.js";
import { gql } from "../api.js";

export const KINDS = [
  ["scene", "findScenes", "scene_filter", "scenes", "bulkSceneUpdate", "BulkSceneUpdateInput"],
  ["image", "findImages", "image_filter", "images", "bulkImageUpdate", "BulkImageUpdateInput"],
  ["gallery", "findGalleries", "gallery_filter", "galleries", "bulkGalleryUpdate", "BulkGalleryUpdateInput"],
];
export const HIDE_KEY = "perfTagLinkHidden";
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const folderRe = (name) => "(?i)[\\\\/]" + name.trim().split(/[\s_.-]+/).map(reEsc).join("[ _.-]?") + "([\\\\/]|$)";

// p: { id, name, alias_list, tags: [{ id, name }] }
export function linkSources(p) {
  const notLinked = `performers: { value: [${JSON.stringify(String(p.id))}], modifier: EXCLUDES }`;
  const tags = p.tags || [];
  const out = tags.map((tg) => ({ key: tg.id, type: "tag", label: tg.name, filter: `{ tags: { value: [${JSON.stringify(tg.id)}], modifier: INCLUDES }, ${notLinked} }` }));
  const seen = new Set();
  for (const n of [p.name, ...(p.alias_list || []), ...tags.map((tg) => tg.name)]) {
    const k = String(n || "").trim().toLowerCase().replace(/[\s_.-]+/g, " ");
    if (k.length < 3 || seen.has(k)) continue;
    seen.add(k);
    out.push({ key: "f:" + k, type: "folder", label: n.trim(), filter: `{ path: { value: ${JSON.stringify(folderRe(n))}, modifier: MATCHES_REGEX }, ${notLinked} }` });
  }
  return out;
}

// [{ src, counts: [[kind, n], …] }] – only the sources with something to link; [] on any error (only a hint)
export async function linkOffers(p) {
  const hidden = new Set(store.get(HIDE_KEY, []));
  const list = linkSources(p).filter((s) => !hidden.has(p.id + ":" + s.key)).slice(0, 12);
  if (!list.length) return [];
  try {
    const d = await gql(`query PerfTagLinks { ${list.map((s, i) => KINDS.map(([k, find, arg]) => `${k}${i}: ${find}(${arg}: ${s.filter}, filter: { per_page: 0 }) { count }`).join(" ")).join(" ")} }`);
    return list
      .map((src, i) => ({ src, counts: KINDS.map(([k]) => [k, d[k + i].count]).filter(([, c]) => c) }))
      .filter((o) => o.counts.length);
  } catch (e) {
    return [];
  }
}

export function hideSource(p, src) {
  store.set(HIDE_KEY, [...new Set([...store.get(HIDE_KEY, []), p.id + ":" + src.key])]);
}

// links everything the source finds; returns how many items
export async function linkAll(p, src) {
  let total = 0;
  for (const [, find, arg, list, bulk, type] of KINDS) {
    const r = await gql(`query PerfTagIds { ${find}(${arg}: ${src.filter}, filter: { per_page: -1 }) { ${list} { id } } }`, undefined, { heavy: true });
    const ids = r[find][list].map((x) => x.id);
    if (!ids.length) continue;
    await gql(`mutation($i: ${type}!) { ${bulk}(input: $i) { id } }`, { i: { ids, performer_ids: { ids: [String(p.id)], mode: "ADD" } } });
    total += ids.length;
  }
  return total;
}
