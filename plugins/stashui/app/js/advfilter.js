// Advanced filter – like classic Stash's "Add filter": criteria (field + modifier + value) on top of the quick filters.
// "All of these" must all match; of the groups below them at least one (inside a group everything). Kept in the list's
// address (adv=…, so playlists keep it too) as short JSON: a list of rows [field, modifier, value, value2], or
// { all: rows, any: [rows, …] } with groups. Turned into Stash's filter here. Rows that aren't complete are left out.

import { esc, icon, openDrawer } from "./ui.js";
import { t } from "./i18n.js";
import { gql, lookTokens } from "./api.js";
import { caps, capsNow } from "./caps.js";

const TXT = ["INCLUDES", "EXCLUDES", "EQUALS", "NOT_EQUALS", "MATCHES_REGEX", "NOT_MATCHES_REGEX", "IS_NULL", "NOT_NULL"];
const NUM = ["EQUALS", "NOT_EQUALS", "GREATER_THAN", "LESS_THAN", "BETWEEN", "NOT_BETWEEN", "IS_NULL", "NOT_NULL"];
// dates and times also know "in the last …" / "more than … ago" (WITHIN and AGO are ours: worked out at each request)
const WHEN = ["WITHIN", "AGO", "GREATER_THAN", "LESS_THAN", "BETWEEN", "NOT_BETWEEN", "EQUALS", "NOT_EQUALS", "IS_NULL", "NOT_NULL"];
const ENUM = ["EQUALS", "NOT_EQUALS", "GREATER_THAN", "LESS_THAN"];
const IDS = ["INCLUDES", "INCLUDES_ALL", "EXCLUDES", "IS_NULL", "NOT_NULL"];
const STU = ["INCLUDES", "EXCLUDES", "IS_NULL", "NOT_NULL"];
const SBX = ["NOT_NULL", "IS_NULL"]; // linked to a stash-box / not linked
const SBXNAME = { NOT_NULL: "is linked to", IS_NULL: "is not linked to" };
const ONEOF = ["EQUALS", "NOT_EQUALS"];
const LOOK = ["EQUALS", "NOT_EQUALS", "INCLUDES", "IS_NULL", "NOT_NULL"];

const MODNAME = {
  INCLUDES: "contains", EXCLUDES: "doesn't contain", EQUALS: "is", NOT_EQUALS: "is not",
  MATCHES_REGEX: "matches regex", NOT_MATCHES_REGEX: "doesn't match regex", IS_NULL: "is empty", NOT_NULL: "is not empty",
  GREATER_THAN: "is greater than", LESS_THAN: "is less than", BETWEEN: "is between", NOT_BETWEEN: "is not between",
  INCLUDES_ALL: "includes all", WITHIN: "in the last", AGO: "more than … ago",
};
const IDMODNAME = { INCLUDES: "includes any", INCLUDES_ALL: "includes all", EXCLUDES: "excludes", IS_NULL: "has none", NOT_NULL: "has some" };

const RES = [["LOW", "240p"], ["R360P", "360p"], ["STANDARD", "480p"], ["WEB_HD", "540p"], ["STANDARD_HD", "720p"], ["FULL_HD", "1080p"], ["QUAD_HD", "1440p"], ["FOUR_K", "4K"], ["EIGHT_K", "8K"]];
const ORI = [["LANDSCAPE", "Landscape"], ["PORTRAIT", "Portrait"], ["SQUARE", "Square"]];
const YESNO = [["true", "Yes"], ["false", "No"]];
export const GENDERS = [
  ["FEMALE", "Female"],
  ["MALE", "Male"],
  ["TRANSGENDER_FEMALE", "Trans female"],
  ["TRANSGENDER_MALE", "Trans male"],
  ["NON_BINARY", "Non-binary"],
  ["INTERSEX", "Intersex"],
];
const QUICK = [["1d", "1 day"], ["1w", "1 week"], ["2w", "2 weeks"], ["1m", "1 month"], ["3m", "3 months"], ["1y", "1 year"]];
const UNITS = [["d", "days"], ["w", "weeks"], ["m", "months"], ["y", "years"]];

// type: text | num | date | time | bool | enum | ori | flag (a string "true"/"false") | missing | tags | perfs | studios |
//       groups | galleries | gender | look (one of the values the performers have) | stashbox
// mul: the field is kept in a smaller unit (seconds, bytes, …) than shown
// sub: the criterion sits in this sub-filter (performers_filter) as `key`
// sec: the heading in the field list
const f = (k, label, type, extra) => Object.assign({ k, label, type }, extra);
const into = (sec, list) => list.map((x) => Object.assign(x, { sec }));
// about a performer of the item (several such lines = one performer who fits them all)
const perf = (key, label, type, extra) => f("perf." + key, label, type, Object.assign({ sub: "performers_filter", key }, extra));
const LOOKS = [
  ["country", "country"],
  ["ethnicity", "ethnicity"],
  ["hair_color", "hair color"],
  ["eye_color", "eye color"],
];
const COMMON = into("General", [
  f("title", "Title", "text"), f("details", "Details", "text"),
  f("rating100", "Rating (0–100)", "num"), f("organized", "Organized", "bool"),
  f("tags", "Tags", "tags"), f("tag_count", "Number of tags", "num"),
  f("studios", "Studio", "studios"),
]);
const PERFORMERS = into("Performers", [
  f("performers", "Performers", "perfs"), f("performer_count", "Number of performers", "num"),
  f("performer_favorite", "Has a favorite performer", "bool"), f("performer_tags", "Performer tags", "tags"),
  f("performer_age", "Performer age in the scene", "num"), perf("age", "Performer age today", "num"),
  perf("gender", "Performer gender", "gender"),
  ...LOOKS.map(([k, l]) => perf(k, "Performer " + l, "look", { look: k })),
  perf("height_cm", "Performer height (cm)", "num"), perf("rating100", "Performer rating (0–100)", "num"),
]);
const DATES = into("Dates", [f("date", "Date", "date"), f("created_at", "Added", "time"), f("updated_at", "Changed", "time")]);
const PATH = into("File", [f("path", "Path", "text")]);
const inOrder = (list) => ["General", "Performers", "Looks", "Dates", "File"].flatMap((sec) => list.filter((x) => x.sec === sec));
export const FIELDS = {
  scene: inOrder([
    ...COMMON,
    ...PERFORMERS,
    ...DATES,
    ...PATH,
    ...into("General", [
      f("play_count", "Times watched", "num"),
      f("play_duration", "Time watched (minutes)", "num", { mul: 60 }), f("resume_time", "Resume position (seconds)", "num"),
      f("o_counter", "O counter", "num"),
      f("groups", "Groups", "groups"), f("galleries", "Galleries", "galleries"),
      f("has_markers", "Has markers", "flag"),
      f("interactive", "Has a funscript", "bool"), f("interactive_speed", "Funscript speed", "num"),
      f("url", "URL", "text"), f("code", "Code", "text"), f("director", "Director", "text"), f("captions", "Subtitles", "text"),
      f("stash_id_endpoint", "Stash-box link", "stashbox", { opts: [] }), f("stash_id_count", "Number of stash-box IDs", "num"),
      f("is_missing", "Is missing", "missing", { opts: ["title", "details", "url", "date", "cover", "studio", "performers", "tags", "stash_id", "phash"] }),
    ]),
    ...into("Dates", [f("last_played_at", "Last watched", "time", { names: { IS_NULL: "never watched", NOT_NULL: "watched at some time" } }), f("production_date", "Production date", "date", { cap: "v32" })]),
    ...into("File", [
      f("duration", "Duration (minutes)", "num", { mul: 60 }),
      f("resolution", "Resolution", "enum", { opts: RES }), f("orientation", "Format", "ori"),
      f("video_codec", "Video codec", "text"), f("audio_codec", "Audio codec", "text"),
      f("framerate", "Frame rate", "num"), f("bitrate", "Bit rate (kbit/s)", "num", { mul: 1000 }), f("file_count", "Number of files", "num"),
    ]),
  ]),
  image: inOrder([
    ...COMMON,
    ...PERFORMERS,
    ...DATES,
    ...PATH,
    ...into("General", [
      f("o_counter", "O counter", "num"), f("galleries", "Galleries", "galleries"), f("photographer", "Photographer", "text"),
      f("is_missing", "Is missing", "missing", { opts: ["title", "studio", "performers", "tags", "galleries"] }),
    ]),
    ...into("File", [f("resolution", "Resolution", "enum", { opts: RES }), f("orientation", "Format", "ori"), f("file_count", "Number of files", "num")]),
  ]),
  gallery: inOrder([
    ...COMMON,
    ...PERFORMERS,
    ...DATES,
    ...PATH,
    ...into("General", [
      f("image_count", "Number of images", "num"),
      f("photographer", "Photographer", "text"), f("url", "URL", "text"), f("code", "Code", "text"),
      f("is_missing", "Is missing", "missing", { opts: ["title", "details", "url", "date", "cover", "studio", "performers", "tags", "scenes"] }),
    ]),
    ...into("File", [f("file_count", "Number of files", "num")]),
  ]),
  performer: inOrder([
    ...into("General", [
      f("rating100", "Rating (0–100)", "num"), f("filter_favorites", "Favorite", "bool"),
      f("tags", "Tags", "tags"), f("tag_count", "Number of tags", "num"),
      f("scene_count", "Number of scenes", "num"), f("image_count", "Number of images", "num"),
      f("o_counter", "O counter", "num"), f("play_count", "Times watched", "num"),
    ]),
    ...into("Looks", [
      f("age", "Age", "num"), f("gender", "Gender", "gender"),
      ...LOOKS.map(([k, l]) => f(k, l[0].toUpperCase() + l.slice(1), "look", { look: k })),
      f("height_cm", "Height (cm)", "num"), f("weight", "Weight (kg)", "num"), f("measurements", "Measurements", "text"),
      f("tattoos", "Tattoos", "text"), f("piercings", "Piercings", "text"),
    ]),
    ...into("Dates", [f("birthdate", "Birthdate", "date"), f("career_start", "Career start", "date"), f("created_at", "Added", "time"), f("updated_at", "Changed", "time")]),
  ]),
};
const fieldOf = (kind, k) => (FIELDS[kind] || []).find((x) => x.k === k);
const MODS = { text: TXT, num: NUM, date: WHEN, time: WHEN, enum: ENUM, tags: IDS, perfs: IDS, galleries: IDS, studios: STU, groups: STU, gender: ONEOF, look: LOOK, stashbox: SBX };
const modsOf = (fd) => MODS[fd.type] || null;
const nullish = (m) => m === "IS_NULL" || m === "NOT_NULL";
const ranged = (m) => m === "BETWEEN" || m === "NOT_BETWEEN";
const relative = (m) => m === "WITHIN" || m === "AGO";
const picked = (type) => ["tags", "perfs", "studios", "groups", "galleries"].includes(type);
// Stash answers nothing for "last watched is empty" – the play count says the same
const byPlays = (r) => r.k === "last_played_at" && nullish(r.m);
// two lines with the same slot can't stand in one group (Stash takes each field once per level)
const slotOf = (fd, r) => (byPlays(r) ? "play_count" : fd.sub ? fd.sub + "." + fd.key : fd.k);

// ---------- Address <-> rows ----------
const rowsOf = (a) => (Array.isArray(a) ? a.filter((r) => Array.isArray(r) && typeof r[0] === "string").map((r) => ({ k: r[0], m: r[1] || "", v: r[2] ?? "", v2: r[3] ?? "" })) : []);
// → { all: rows, any: [rows, …] }
export function parseAdv(s) {
  try {
    const a = JSON.parse(s || "[]");
    if (Array.isArray(a)) return { all: rowsOf(a), any: [] };
    return { all: rowsOf(a.all), any: (Array.isArray(a.any) ? a.any : []).map(rowsOf).filter((g) => g.length) };
  } catch (e) {
    return { all: [], any: [] };
  }
}
export function advStr({ all, any }) {
  const out = (rows) => rows.map((r) => [r.k, r.m, r.v, r.v2]);
  if (any.length) return JSON.stringify({ all: out(all), any: any.map(out) });
  return all.length ? JSON.stringify(out(all)) : "";
}

// "2w" → the moment two weeks before now (null when it isn't such a value)
export function ago(value, now = new Date()) {
  const m = /^(\d{1,4})([dwmy])$/.exec(String(value));
  if (!m || !Number(m[1])) return null;
  const n = Number(m[1]);
  const d = new Date(now);
  if (m[2] === "d" || m[2] === "w") d.setDate(d.getDate() - n * (m[2] === "w" ? 7 : 1));
  else {
    const day = d.getDate();
    d.setMonth(d.getMonth() - n * (m[2] === "y" ? 12 : 1));
    if (d.getDate() !== day) d.setDate(0); // (31 March − 1 month = the end of February)
  }
  return d;
}
const two = (n) => String(n).padStart(2, "0");
const dayOf = (d) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
// Stash ignores a performer's age inside performers_filter (the birthdate works there), so "age today" is asked as
// the birthdates that give it: n years old = born after the day n+1 years ago, up to the day n years ago
function bornFor(m, a, b, now = new Date()) {
  if (nullish(m)) return { modifier: m, value: "" };
  const day = (years, plus = 0) => {
    const d = ago(years + "y", now) || new Date(now); // (0 years: today)
    d.setDate(d.getDate() + plus);
    return dayOf(d);
  };
  if (m === "GREATER_THAN") return { modifier: "LESS_THAN", value: day(a + 1, 1) };
  if (m === "LESS_THAN") return { modifier: "GREATER_THAN", value: day(a) };
  const [from, to] = ranged(m) ? [Math.min(a, b), Math.max(a, b)] : [a, a];
  return { modifier: m === "EQUALS" || m === "BETWEEN" ? "BETWEEN" : "NOT_BETWEEN", value: day(to + 1, 1), value2: day(from) };
}

// One row → [key, Stash's criterion], or null when it isn't complete
function criterionOf(kind, r) {
  const fd = fieldOf(kind, r.k);
  if (!fd) return null;
  const has = (x) => x !== "" && x != null && !(Array.isArray(x) && !x.length);
  const m = r.m;
  if (byPlays(r)) return ["play_count", { modifier: m === "IS_NULL" ? "EQUALS" : "GREATER_THAN", value: 0 }];
  switch (fd.type) {
    case "bool":
      return r.v === "true" || r.v === "false" ? [fd.k, r.v === "true"] : null;
    case "flag":
      return r.v === "true" || r.v === "false" ? [fd.k, r.v] : null;
    case "missing":
      return has(r.v) ? [fd.k, String(r.v)] : null;
    case "ori":
      return has(r.v) ? [fd.k, { value: [r.v] }] : null;
    case "gender":
      return has(r.v) ? [fd.k, { modifier: m, value: String(r.v) }] : null;
    case "tags":
    case "perfs":
    case "studios":
    case "groups":
    case "galleries": {
      const c = { modifier: m };
      if (nullish(m)) return [fd.k, c];
      if (!has(r.v)) return null;
      c.value = r.v;
      if (fd.type !== "perfs" && fd.type !== "galleries") c.depth = fd.type === "studios" || fd.type === "groups" ? -1 : 0;
      return [fd.k, c];
    }
    case "look":
    case "text":
      if (nullish(m)) return [fd.k, { modifier: m, value: "" }];
      return has(r.v) ? [fd.k, { modifier: m, value: String(r.v) }] : null;
    case "enum":
      return has(r.v) ? [fd.k, { modifier: m, value: String(r.v) }] : null;
    case "stashbox": // StashIDCriterionInput: no box picked = any
      return [fd.k, { endpoint: r.v ? String(r.v) : undefined, stash_id: "", modifier: m }];
    case "date":
    case "time": {
      if (nullish(m)) return [fd.k, { modifier: m, value: "" }];
      if (relative(m)) {
        const d = ago(r.v);
        if (!d) return null;
        return [fd.k, { modifier: m === "WITHIN" ? "GREATER_THAN" : "LESS_THAN", value: fd.type === "time" ? d.toISOString() : dayOf(d) }];
      }
      if (!has(r.v) || (ranged(m) && !has(r.v2))) return null;
      const s = (d) => (fd.type === "time" ? d + " 00:00" : d);
      const c = { modifier: m, value: s(r.v) };
      if (ranged(m)) c.value2 = s(r.v2);
      return [fd.k, c];
    }
    case "num": {
      if (nullish(m)) return [fd.k, { modifier: m, value: 0 }];
      if (!has(r.v) || (ranged(m) && !has(r.v2))) return null;
      const n = (x) => Math.round(Number(x) * (fd.mul || 1));
      if (isNaN(n(r.v)) || (ranged(m) && isNaN(n(r.v2)))) return null;
      const c = { modifier: m, value: n(r.v) };
      if (ranged(m)) c.value2 = n(r.v2);
      return [fd.k, c];
    }
  }
  return null;
}

// Hangs `extra` onto the end of a filter's AND chain (a filter has one AND, which holds the next filter). The groups'
// OR chain has to stay last: Stash refuses AND and OR in the same filter, so `extra` goes in before it.
const tail = (f) => {
  let at = f;
  while (at.AND && typeof at.AND === "object" && !at.AND.OR && !at.AND.NOT) at = at.AND;
  return at;
};
export function andInto(filter, extra) {
  if (!extra || !Object.keys(extra).length) return filter;
  const at = tail(filter);
  const rest = at.AND; // (the groups, if there are any)
  at.AND = extra;
  if (rest) {
    const end = tail(extra);
    if (end.AND || end.OR || end.NOT) throw new Error(t("Stash can't combine two filters with groups"));
    end.AND = rest;
  }
  return filter;
}

// Rows that all have to match → filter nodes: one, unless a field comes twice (sub-filters are merged: one performer)
function nodesOf(kind, rows) {
  const nodes = [];
  for (const r of rows) {
    let c = criterionOf(kind, r);
    if (!c) continue;
    const fd = fieldOf(kind, r.k);
    let key = fd.sub ? fd.key : c[0];
    if (r.k === "perf.age") (key = "birthdate"), (c = [key, bornFor(r.m, c[1].value, c[1].value2)]);
    const free = (n) => (fd.sub ? !n[fd.sub] || !(key in n[fd.sub]) : !(key in n));
    let node = nodes.find(free);
    if (!node) nodes.push((node = {}));
    if (fd.sub) (node[fd.sub] = node[fd.sub] || {})[key] = c[1];
    else node[key] = c[1];
  }
  return nodes;
}

// rows (or their text) → Stash filter ({} when there is nothing)
export function advToFilter(kind, src) {
  const { all, any } = typeof src === "string" ? parseAdv(src) : src || { all: [], any: [] };
  // each group is one node, linked by OR (a second line for the same field is left out – the drawer doesn't allow it)
  const groups = any.map((rows) => nodesOf(kind, rows)[0]).filter(Boolean);
  let acc = groups.length ? { AND: groups.reduceRight((next, g) => (next ? Object.assign({}, g, { OR: next }) : g), null) } : null;
  for (const node of nodesOf(kind, all).reverse()) {
    if (!acc) acc = node;
    else acc = Object.assign({}, node, acc.AND && acc.AND.OR && Object.keys(acc).length === 1 ? acc : { AND: acc });
  }
  return acc || {};
}

export function advCount(kind, src) {
  const { all, any } = typeof src === "string" ? parseAdv(src) : src;
  return [all, ...any].flat().filter((r) => criterionOf(kind, r)).length;
}

// ---------- The drawer ----------
let looks = null; // field → the values the performers have, most common first (asked once)
async function loadLooks() {
  if (looks) return looks;
  const d = await gql(`query AdvLooks { findPerformers(filter: { per_page: -1 }) { performers { country ethnicity hair_color eye_color } } }`, {}, { heavy: true });
  const { countryOf } = await import("./views/performers.js");
  const out = {};
  for (const [field] of LOOKS) {
    const n = new Map();
    for (const p of d.findPerformers.performers) for (const v of lookTokens(field, p[field])) n.set(v, (n.get(v) || 0) + 1);
    out[field] = [...n].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([v]) => [v, field === "country" ? countryOf(v) : v]);
  }
  return (looks = out);
}

export function openAdvFilter(kind, src, onApply) {
  const known = (rows) => rows.filter((r) => fieldOf(kind, r.k));
  const parsed = parseAdv(src);
  // lists[0] = "All of these", the rest are the groups
  let lists = [known(parsed.all), ...parsed.any.map(known).filter((g) => g.length)];
  const fields = () => FIELDS[kind].filter((x) => !x.cap || (capsNow() || {})[x.cap]);
  const dr = openDrawer({
    title: t("Advanced filter"),
    body: "",
    foot: `<button type="button" class="kb-btn is-ghost" data-advclear>${t("Clear")}</button><span class="kb-spacer"></span><button type="button" class="kb-btn" data-advcancel>${t("Cancel")}</button><button type="button" class="kb-btn is-primary" data-advapply>${t("Apply")}</button>`,
  });
  const el = dr.el;
  el.classList.add("kb-advf");
  const body = el.querySelector(".kb-drawer-body");

  const blank = (fd, m) => (picked(fd.type) ? [] : relative(m) ? "1w" : "");
  const fresh = (k) => {
    const fd = fieldOf(kind, k);
    const m = modsOf(fd);
    return { k, m: m ? m[0] : "", v: blank(fd, m && m[0]), v2: "" };
  };
  const freshFor = (list) => {
    const used = new Set(list.map((r) => slotOf(fieldOf(kind, r.k), r)));
    return fresh((fields().find((x) => !used.has(slotOf(x, { k: x.k }))) || fields()[0]).k);
  };

  const select = (value, opts, empty) =>
    `<select class="kb-field" data-v="v"><option value="">${empty}</option>${opts.map(([v, l]) => `<option value="${esc(v)}"${value === v ? " selected" : ""}>${esc(l)}</option>`).join("")}</select>`;
  const translated = (opts) => opts.map(([v, l]) => [v, t(l)]);

  function valueHtml(r) {
    const fd = fieldOf(kind, r.k);
    if (nullish(r.m) && fd.type !== "stashbox") return "";
    const inp = (type, key, extra = "") => `<input class="kb-field" type="${type}" data-v="${key}" value="${esc(r[key])}" ${extra}>`;
    const two = (type, extra) => inp(type, "v", extra) + (ranged(r.m) ? `<span class="kb-advf-and">${t("and")}</span>` + inp(type, "v2", extra) : "");
    if (relative(r.m)) {
      const [, n = "", unit = "d"] = /^(\d*)([dwmy])$/.exec(r.v) || [];
      return `<span class="kb-advf-quick">${QUICK.map(([v, l]) => `<button type="button" class="kb-chip${r.v === v ? " is-on" : ""}" data-rel="${v}">${t(l)}</button>`).join("")}</span>
        <input class="kb-field kb-advf-n" type="number" min="1" max="9999" data-reln value="${n}" aria-label="${t("Number")}">
        <select class="kb-field kb-advf-unit" data-relu aria-label="${t("Unit")}">${UNITS.map(([v, l]) => `<option value="${v}"${v === unit ? " selected" : ""}>${t(l)}</option>`).join("")}</select>`;
    }
    switch (fd.type) {
      case "bool":
      case "flag":
        return select(r.v, translated(YESNO), t("choose …"));
      case "ori":
        return select(r.v, translated(ORI), t("choose …"));
      case "gender":
        return select(r.v, translated(GENDERS), t("choose …"));
      case "enum":
        return select(r.v, fd.opts, t("choose …"));
      case "stashbox":
        return select(r.v, fd.opts, t("any stash-box"));
      case "missing":
        return select(r.v, fd.opts.map((v) => [v, t("missing: " + v)]), t("choose …"));
      case "look": {
        const opts = (looks && looks[fd.look]) || [];
        return select(r.v, !r.v || opts.some(([v]) => v === r.v) ? opts : [[r.v, r.v], ...opts], looks ? t("choose …") : t("Loading …"));
      }
      case "tags":
      case "perfs":
      case "studios":
      case "galleries":
        return `<div class="kb-tagpick kb-advf-pick" data-pick></div>`;
      case "groups":
        return `<div class="kb-advf-pick" data-groups></div>`;
      case "date":
      case "time":
        return two("date");
      case "num":
        return two("number", 'step="any"');
      default:
        return inp("text", "v", `placeholder="${t("text")}"`);
    }
  }

  const fieldOptions = (k) => {
    const list = fields();
    return [...new Set(list.map((x) => x.sec))]
      .map((sec) => `<optgroup label="${esc(t(sec))}">${list.filter((x) => x.sec === sec).map((x) => `<option value="${x.k}"${x.k === k ? " selected" : ""}>${esc(t(x.label))}</option>`).join("")}</optgroup>`)
      .join("");
  };

  function rowHtml(r, g, i, twice) {
    const fd = fieldOf(kind, r.k);
    const mods = modsOf(fd);
    const names = fd.type === "stashbox" ? SBXNAME : picked(fd.type) ? IDMODNAME : Object.assign({}, MODNAME, fd.names);
    const note = twice
      ? `<p class="kb-hint kb-advf-note is-bad">${t("This field is in this group already – a group takes each field once.")}</p>`
      : r.k === "last_played_at" && r.m === "AGO"
        ? `<p class="kb-hint kb-advf-note">${t("Never watched scenes are not included.")}</p>`
        : "";
    return `<div class="kb-advf-row" data-g="${g}" data-i="${i}">
      <select class="kb-field" data-k aria-label="${t("Field")}">${fieldOptions(r.k)}</select>
      ${mods ? `<select class="kb-field" data-m aria-label="${t("Condition")}">${mods.map((m) => `<option value="${m}"${m === r.m ? " selected" : ""}>${t(names[m])}</option>`).join("")}</select>` : ""}
      <span class="kb-advf-val">${valueHtml(r)}</span>
      <button type="button" class="kb-btn is-icon is-ghost" data-rmrow title="${t("Remove")}" aria-label="${t("Remove")}">${icon("close")}</button>
      ${note}
    </div>`;
  }

  // a group (not "All of these") with two lines for the same field
  const twiceIn = (list) => {
    const seen = new Set();
    return list.map((r) => {
      const slot = slotOf(fieldOf(kind, r.k), r);
      const again = seen.has(slot);
      seen.add(slot);
      return again;
    });
  };

  function paint() {
    const listHtml = (list, g) => {
      const twice = g ? twiceIn(list) : [];
      return list.map((r, i) => rowHtml(r, g, i, twice[i])).join("") + `<button type="button" class="kb-btn" data-add="${g}">${icon("plus")}<span>${t("Add criterion")}</span></button>`;
    };
    const top = body.scrollTop;
    body.innerHTML =
      `<h3 class="kb-advf-h">${t("All of these")}</h3>` +
      (lists.flat().length ? "" : `<p class="kb-hint">${t("Every line has to match. The quick filters above stay as they are.")}</p>`) +
      listHtml(lists[0], 0) +
      `<h3 class="kb-advf-h">${t("At least one of these groups")}</h3>` +
      (lists.length > 1 ? "" : `<p class="kb-hint">${t("For “either … or …”: inside a group every line has to match, and one group is enough.")}</p>`) +
      lists
        .slice(1)
        .map((list, n) => `${n ? `<div class="kb-advf-or">${t("or")}</div>` : ""}<div class="kb-advf-group">${listHtml(list, n + 1)}</div>`)
        .join("") +
      `<button type="button" class="kb-btn" data-addgroup>${icon("plus")}<span>${t("Add group")}</span></button>`;
    body.scrollTop = top;
    el.querySelector("[data-advapply]").disabled = lists.slice(1).some((list) => twiceIn(list).includes(true));
    mountPickers();
  }

  const rowAt = (node) => {
    const row = node.closest("[data-i]");
    return row && { r: lists[Number(row.dataset.g)][Number(row.dataset.i)], row, list: lists[Number(row.dataset.g)], i: Number(row.dataset.i) };
  };

  async function mountPickers() {
    for (const host of body.querySelectorAll("[data-pick], [data-groups]")) {
      const { r } = rowAt(host);
      const { type } = fieldOf(kind, r.k);
      const onChange = (ids) => (r.v = ids);
      if (type === "tags") (await import("./views/tagpicker.js")).tagPicker(host, { include: r.v, exclude: [], allowExclude: false, placeholder: t("Add tag"), onChange });
      else if (type === "perfs") (await import("./views/perfpicker.js")).perfPicker(host, { include: r.v, modes: false, onChange });
      else if (type === "studios") (await import("./views/studiopicker.js")).studioPicker(host, { include: r.v, multi: true, placeholder: t("Add studio …"), onChange });
      else if (type === "galleries") {
        const m = await import("./views/gallerypicker.js");
        const names = {};
        if (r.v.length) {
          const d = await gql(`query($ids: [ID!]) { findGalleries(ids: $ids) { galleries { id title files { path } folder { path } } } }`, { ids: r.v }).catch(() => null);
          for (const g of d ? d.findGalleries.galleries : []) names[g.id] = m.galleryName(g);
        }
        m.galleryPicker(host, { include: r.v, names, placeholder: t("Search galleries"), onChange });
      } else groupChooser(host, r);
    }
  }

  // Groups: the chosen ones as chips, a list to add one
  let groups = null;
  async function groupChooser(host, r) {
    groups = groups || gql(`query { findGroups(filter: { per_page: -1, sort: "name" }) { groups { id name } } }`).then((d) => d.findGroups.groups);
    const all = await groups.catch(() => []);
    const draw = () => {
      const name = (id) => (all.find((g) => g.id === id) || { name: "#" + id }).name;
      host.innerHTML = `<div class="kb-chips">${r.v.map((id) => `<span class="kb-chip is-on">${esc(name(id))}<button type="button" data-ungroup="${esc(id)}" aria-label="${t("Remove")}">×</button></span>`).join("")}</div>
        <select class="kb-field" data-addone aria-label="${t("Groups")}"><option value="">${all.length ? t("Add group …") : t("No groups yet")}</option>${all.filter((g) => !r.v.includes(g.id)).map((g) => `<option value="${esc(g.id)}">${esc(g.name)}</option>`).join("")}</select>`;
    };
    host.onchange = (e) => {
      if (e.target.matches("[data-addone]") && e.target.value) (r.v = [...r.v, e.target.value]), draw();
    };
    host.onclick = (e) => {
      const b = e.target.closest("[data-ungroup]");
      if (b) (r.v = r.v.filter((id) => id !== b.dataset.ungroup)), draw();
    };
    draw();
  }

  // a number + unit typed by hand: the buttons follow without the line being drawn again (the field keeps the cursor)
  const typed = (at) => {
    const n = at.row.querySelector("[data-reln]").value;
    at.r.v = n ? n + at.row.querySelector("[data-relu]").value : "";
    at.row.querySelectorAll("[data-rel]").forEach((b) => b.classList.toggle("is-on", b.dataset.rel === at.r.v));
  };
  body.addEventListener("input", (e) => {
    const at = rowAt(e.target);
    if (!at) return;
    if (e.target.matches("[data-reln], [data-relu]")) return typed(at);
    if (e.target.dataset.v) at.r[e.target.dataset.v] = e.target.value;
  });
  body.addEventListener("change", (e) => {
    const at = rowAt(e.target);
    if (!at) return;
    if (e.target.matches("[data-k]")) {
      at.list[at.i] = fresh(e.target.value);
      return paint();
    }
    if (e.target.matches("[data-m]")) {
      // (a date from the calendar and "2 weeks" don't fit each other)
      if (relative(at.r.m) !== relative(e.target.value)) (at.r.v = blank(fieldOf(kind, at.r.k), e.target.value)), (at.r.v2 = "");
      at.r.m = e.target.value;
      return paint();
    }
    if (e.target.matches("[data-reln], [data-relu]")) return typed(at);
    if (e.target.dataset.v) at.r[e.target.dataset.v] = e.target.value;
  });
  body.addEventListener("click", (e) => {
    const rel = e.target.closest("[data-rel]");
    if (rel) {
      rowAt(rel).r.v = rel.dataset.rel;
      return paint();
    }
    if (e.target.closest("[data-rmrow]")) {
      const at = rowAt(e.target);
      at.list.splice(at.i, 1);
      lists = lists.filter((list, g) => !g || list.length); // (an empty group goes away)
      return paint();
    }
    const add = e.target.closest("[data-add]");
    if (add) {
      const list = lists[Number(add.dataset.add)];
      list.push(freshFor(list));
      return paint();
    }
    if (e.target.closest("[data-addgroup]")) {
      lists.push([freshFor([])]);
      paint();
    }
  });
  const result = () => {
    const done = lists.map((list) => list.filter((r) => criterionOf(kind, r)));
    return { all: done[0], any: done.slice(1).filter((g) => g.length) };
  };
  el.querySelector("[data-advcancel]").onclick = () => dr.close();
  el.querySelector("[data-advclear]").onclick = () => {
    onApply({ all: [], any: [] });
    dr.close();
  };
  el.querySelector("[data-advapply]").onclick = () => {
    onApply(result());
    dr.close();
  };
  if (!lists.flat().length) lists[0].push(freshFor([]));
  paint();
  // what arrives later: then the drawer is drawn again
  caps().then((c) => c.v32 && el.isConnected && paint());
  if (FIELDS[kind].some((x) => x.type === "look"))
    loadLooks()
      .then(() => el.isConnected && paint())
      .catch((e) => console.warn("performer values", e));
  // the stash-boxes set up in Stash (for the "Stash-box link" criterion)
  const sbx = FIELDS[kind].find((x) => x.type === "stashbox");
  if (sbx && !sbx.opts.length)
    gql(`query SbxList { configuration { general { stashBoxes { endpoint name } } } }`)
      .then((d) => {
        sbx.opts = ((d.configuration.general || {}).stashBoxes || []).map((b) => [b.endpoint, b.name || b.endpoint]);
        if (sbx.opts.length && el.isConnected) paint();
      })
      .catch(() => {});
}
