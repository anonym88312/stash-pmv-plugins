// one list of two kinds (scenes and images) in one order, for the "Both" tab of a folder's page.
// Stash gives each kind page by page in the chosen sort; the two are merged here by the same key. Random takes turns by
// chance, weighted by how many of each are left (seeded: the page built again shows the same order).

export const MIX_KINDS = ["scene", "image"];
export const MIX_SORTS = [["created_at", "Recently added"], ["date", "Date"], ["rating", "Rating"], ["title", "Title"], ["path", "Path"], ["random", "Random"]];

const fileOf = (kind, x) => (kind === "scene" ? (x.files || [])[0] : (x.visual_files || [])[0]) || {};

// The value a list is sorted by (null sorts lowest, as in Stash)
export function mixValue(sort, kind, x) {
  switch (sort) {
    case "created_at": {
      const n = x.created_at ? Date.parse(x.created_at) : NaN;
      return Number.isNaN(n) ? null : n;
    }
    case "date":
      return x.date || null;
    case "rating":
      return x.rating100 == null ? null : Number(x.rating100);
    case "title":
      return x.title || fileOf(kind, x).basename || "";
    case "path":
      return fileOf(kind, x).path || "";
    default:
      return null;
  }
}

const coll = typeof Intl !== "undefined" ? new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }) : null;
export function mixCompare(a, b) {
  if (a === b) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return coll ? coll.compare(String(a), String(b)) : String(a) < String(b) ? -1 : 1;
}

// A small seeded random number generator (the same seed, the same turns)
export function seededRandom(seedStr) {
  let h = 1779033703 ^ String(seedStr).length;
  for (const c of String(seedStr)) {
    h = Math.imul(h ^ c.charCodeAt(0), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = a;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

// fetch(kind, page, perPage) → { count, items } in the chosen order. next(n) → [{ kind, raw }, …] (fewer at the end).
export function mixPager({ kinds = MIX_KINDS, fetch, sort, dir, seed, per = 60 }) {
  const s = kinds.map((kind) => ({ kind, buf: [], page: 0, count: null, taken: 0, more: true }));
  const rand = sort === "random" ? seededRandom(seed || "mix") : null;
  const sign = dir === "ASC" ? 1 : -1;
  const fill = async (x) => {
    if (x.buf.length || !x.more) return;
    x.page++;
    const r = await fetch(x.kind, x.page, per);
    x.count = r.count;
    x.buf.push(...r.items);
    if (r.items.length < per || x.page * per >= r.count) x.more = false;
  };
  const head = (x) => mixValue(sort, x.kind, x.buf[0]);
  async function next(n) {
    const out = [];
    while (out.length < n) {
      await Promise.all(s.map(fill));
      const live = s.filter((x) => x.buf.length);
      if (!live.length) break;
      let pick = live[0];
      if (live.length > 1) {
        if (rand) {
          const left = live.map((x) => Math.max(1, (x.count || 0) - x.taken));
          let r = rand() * left.reduce((a, b) => a + b, 0);
          for (let i = 0; i < live.length; i++) {
            if ((r -= left[i]) < 0) {
              pick = live[i];
              break;
            }
          }
        } else {
          for (const x of live.slice(1)) if (sign * mixCompare(head(x), head(pick)) < 0) pick = x; // (equal: the first kind first)
        }
      }
      out.push({ kind: pick.kind, raw: pick.buf.shift() });
      pick.taken++;
    }
    return out;
  }
  return {
    next,
    get count() {
      return s.every((x) => x.count != null) ? s.reduce((a, x) => a + x.count, 0) : null;
    },
    // each kind's total ({ scene: n, image: n }; null until the first page)
    get counts() {
      return s.every((x) => x.count != null) ? Object.fromEntries(s.map((x) => [x.kind, x.count])) : null;
    },
  };
}
