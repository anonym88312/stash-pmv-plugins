// Smoke tests and screenshots in headless Chromium: "dev smoke", "dev shot", "dev shots".
const fs = require("fs");
const path = require("path");
const { parseArgs } = require("util");
const { chromium } = require("playwright-core");

const STASH = process.env.STASH_URL;
const OUT = path.join(__dirname, "out");
const UI = "/plugin/stashui/assets/index.html#/";
const BIG = "1600x1000"; // the sizes used in docs/screenshots
const SMALL = "1440x900";

// Every page: its address, the element that must appear, and optionally a step to do first.
// {scene}, {image} … become the ID of a sample item. A new page only needs a line here.
const PAGES = {
  "home": { url: UI, see: "#main > *" },
  "scenes": { url: UI + "scenes", see: "#main a[href*='scene/']" },
  "images": { url: UI + "images", see: "#main img" },
  "galleries": { url: UI + "galleries", see: "#main a[href*='gallery/']" },
  "gallery": { url: UI + "gallery/{gallery}", see: "#main img" },
  "folders": { url: UI + "folders", see: "#main > *" },
  "tags": { url: UI + "tags", see: "#main a[href*='tag/']" },
  "tag": { url: UI + "tag/{tag}", see: "#main > *" },
  "studios": { url: UI + "studios", see: "#main a[href*='studio/']" },
  "performers": { url: UI + "performers", see: "#main a[href*='performer/']" },
  "performer": { url: UI + "performer/{performer}", see: "#main > *" },
  "markers": { url: UI + "markers", see: "#main > *" },
  "history": { url: UI + "history", see: "#main > *" },
  "stats": { url: UI + "stats", see: "#main > *" },
  "duplicates": { url: UI + "duplicates", see: "#main > *" },
  "queue": { url: UI + "queue", see: "#main > *" },
  "split": { url: UI + "split", see: "iframe" },
  "tasks": { url: UI + "tasks", see: "#main > *" },
  "settings": { url: UI + "settings", see: "#main > *" },
  "plugins": { url: UI + "plugins", see: "#main > *" },
  "player": { url: UI + "scene/{scene}", see: "#overlay-root video" },
  "viewer": { url: UI + "image/{image}", see: "#overlay-root img" },
  "pmv": { url: "/plugin/pmvGenerator/assets/index.html", see: "#main > *", size: SMALL },
  "storm-panel": { url: "/?classic=1", see: ".ms-panel", size: SMALL, before: (page) => page.click(".ms-nav-btn") },
  "storm": { url: "/plugin/mediaStorm/assets/stage.html", see: "body img, body video", size: SMALL },
  "redtok": { url: "/plugin/redtok/assets/index.html", see: "body > *", size: SMALL },
  "classic": { url: "/?classic=1", see: ".navbar-buttons", size: SMALL },
};

// One harmless call to each plugin's Python backend; none of them needs the internet
const BACKENDS = [
  ["stashui", { mode: "funscript_list" }],
  ["redtok", { mode: "conf" }],
  ["pmvGenerator", { mode: "extract_audio", scene_id: "{scene}", start: 0, end: 2 }],
  ["mediaStorm", { mode: "suggest", query: "" }],
];

// Screenshots always blur videos, pictures, titles and descriptions, so nobody shares adult content by accident.
const PICTURES = "video, canvas, img, [style*='url(']";
const TEXTS = [
  // Stash UI
  ".kb-placard, .kb-topbar-title, .kb-plc-title, .kb-plc-text, .kb-plc-path, .kb-plc-meta a, .kb-upnext-item",
  ".kb-scard-title, .kb-scard-details, .kb-queue-title, .kb-mini-title, .kb-tg-title, .kb-tg-path, .kb-mk small",
  ".kb-st-hero b, .kb-st-name, .kb-dupe-item > b, .kb-dupe-path",
  "[data-shot-title]", // the heading of a gallery or group, see capture()
  // classic Stash
  ".card-section-title, .TruncatedText, .file-path, .scene-header",
  // RedTok, with its tags and creators
  ".info, .ddesc, .bio, .pname, .dhead b, .phead h1, .ph h2, .urow, .srow-main, .ngrid",
  ".chips .chipb, .xchips .chipb, .ptagbar .chipb",
].join(", ");
// The names of the sample files and texts: "dev smoke" fails when one of them is readable
const SAMPLE_TEXT = /\w\.(mp4|mkv|avi|jpg)\b|Sample (scene|gallery)/;

// :not(#_#_) wins over the plugins' own rules. No transition, or the picture is taken before the blur is there.
const blur = (what, size) => `:is(${what}):not(#_#_) { filter: blur(${size}) !important; transition: none !important; animation: none !important; }\n`;

// Without --online nothing may come from other websites. The browser's own requests are easy to block, but the
// plugins' Python backends can fetch things too; these are their modes that do.
const ONLINE_MODES = /^(api|images?|download|dl_add|suggest|live_start|share_net|rg_.*|box_.*|ssd_.*)$/;

// Stash UI looks whether plugins bring certain optional files. Not finding them is normal.
const OPTIONAL_FILES = new RegExp("/plugin/(" + [
  "[^/]+/assets/(stashui\\.js|icon\\.(svg|png|webp)|app/|dist/|ui/|web/|kb-no-such-page-.*)",
  "stash-randomBackgrounds/javascript", // another plugin Media Storm works with
].join("|") + ")$");

const { positionals, values: opt } = parseArgs({
  allowPositionals: true,
  options: {
    online: { type: "boolean", default: false },
    size: { type: "string" },
    lang: { type: "string", default: "en" },
    wait: { type: "string" },
    out: { type: "string" },
  },
});

const isLocal = (url) => !/^(https?|wss?):/.test(url) || new URL(url).host === new URL(STASH).host;

async function gql(query, variables) {
  const r = await fetch(STASH + "/graphql", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const { data, errors } = await r.json();
  if (errors) throw new Error(errors.map((e) => e.message).join("; "));
  return data;
}

async function sampleIds() {
  const d = await gql(`{
    findScenes(scene_filter: { path: { value: "Test pattern", modifier: INCLUDES } }) { scenes { id } }
    findImages(filter: { per_page: 1 }) { images { id } }
    findGalleries(filter: { per_page: 1 }) { galleries { id } }
    findPerformers(filter: { per_page: 1 }) { performers { id } }
    findTags(filter: { per_page: 1 }) { tags { id } }
  }`);
  return {
    scene: d.findScenes.scenes[0].id,
    image: d.findImages.images[0].id,
    gallery: d.findGalleries.galleries[0].id,
    performer: d.findPerformers.performers[0].id,
    tag: d.findTags.tags[0].id,
  };
}
const fill = (text, ids) => text.replace(/\{(\w+)\}/g, (all, k) => ids[k] || all);

// Opens a page in a fresh browser profile. Returns it with the list of problems seen so far.
async function open(browser, target, ids) {
  const [width, height] = (opt.size || target.size || BIG).split("x").map(Number);
  if (!width || !height) throw new Error("--size must look like 1600x1000");
  const context = await browser.newContext({
    viewport: { width, height },
    locale: opt.lang,
    timezoneId: "UTC",
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  await context.addInitScript((lang) => localStorage.setItem("stashui.lang", lang), opt.lang);
  if (!opt.online) await blockInternet(context);

  const page = await context.newPage();
  const problems = [];
  page.on("pageerror", (e) => problems.push("Uncaught error: " + (e.stack || e.message)));
  page.on("console", (m) => {
    const url = m.location().url || "";
    if (m.type() !== "error" || !isLocal(url) || OPTIONAL_FILES.test(url)) return;
    if (/^Failed to load resource|stash-randomBackgrounds/.test(m.text())) return; // seen below, with its address
    problems.push("Console error: " + m.text());
  });
  page.on("response", (r) => {
    if (r.status() >= 400 && isLocal(r.url()) && !OPTIONAL_FILES.test(r.url())) problems.push(`HTTP ${r.status()}: ${r.url()}`);
  });

  try {
    await page.goto(STASH + fill(target.url, ids), { waitUntil: "load" });
    if (target.before) await target.before(page);
    await page.locator(target.see).first().waitFor({ state: "visible", timeout: 20000 });
    if (opt.wait) await page.locator(opt.wait).first().waitFor({ state: "visible", timeout: 20000 });
    await settle(page);
  } catch (e) {
    problems.push(e.message.split("\n")[0] + ` (waiting for ${opt.wait || target.see})`);
  }
  return { page, problems, close: () => context.close() };
}

async function blockInternet(context) {
  await context.route((url) => !isLocal(url.href), (route) => route.abort());
  await context.route(STASH + "/graphql", (route) => {
    const body = route.request().postData() || "";
    const { variables } = body.startsWith("{") ? JSON.parse(body) : {};
    const mode = Object.values(variables || {}).map((v) => v && v.mode).find(Boolean);
    if (!body.includes("runPluginOperation") || !ONLINE_MODES.test(mode)) return route.continue();
    return route.fulfill({ json: { data: { runPluginOperation: { error: "Blocked by the devcontainer (use --online)" } } } });
  });
}

// Waits until fonts and visible pictures are there. Some pages never go quiet, so it gives up after a few seconds.
async function settle(page) {
  await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
  await page.waitForFunction(() => document.fonts.status === "loaded" && [...document.images].every((i) => {
    const r = i.getBoundingClientRect();
    return i.complete || r.bottom < 0 || r.top > innerHeight;
  }), null, { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(500);
}

async function capture(page) {
  if (/#\/(gallery|group)\/\d/.test(page.url())) {
    await page.evaluate(() => document.querySelectorAll("#main .kb-h1").forEach((h) => h.setAttribute("data-shot-title", "")));
  }
  return page.screenshot({ style: blur(PICTURES, "40px") + blur(TEXTS, "max(8px, 0.6em)") });
}

async function screenshot(page, file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, await capture(page));
  console.log("     " + path.relative(process.cwd(), file));
}

async function shots(browser, names) {
  const ids = await sampleIds();
  let failed = 0;
  for (const name of names) {
    const target = PAGES[name] || { url: name, see: "body" };
    const { page, problems, close } = await open(browser, target, ids);
    const file = name.replace(/[^\w-]+/g, "_").replace(/^_+|_+$/g, "") || "page";
    console.log(name);
    await screenshot(page, opt.out ? path.resolve(opt.out) : path.join(OUT, file + ".png"));
    problems.forEach((p) => console.log("     " + p));
    if (problems.length) failed++;
    await close();
  }
  return failed;
}

async function smoke(browser) {
  const ids = await sampleIds();
  let failed = 0;
  const result = (name, problems) => {
    console.log(`${problems.length ? "FAIL" : "ok  "} ${name}`);
    problems.forEach((p) => console.log("     " + p));
    if (problems.length) failed++;
  };
  const attempt = async (name, test) => {
    try { await test(); result(name, []); } catch (e) { result(name, [e.message.split("\n")[0]]); }
  };

  await attempt("all plugins are loaded", async () => {
    const loaded = (await gql("{ plugins { id enabled } }")).plugins.filter((p) => p.enabled).map((p) => p.id);
    const missing = BACKENDS.map(([id]) => id).filter((id) => !loaded.includes(id));
    if (missing.length) throw new Error("Not loaded: " + missing.join(", "));
  });

  for (const [id, args] of BACKENDS) {
    await attempt(`backend: ${id}`, async () => {
      const args2 = JSON.parse(fill(JSON.stringify(args), ids));
      const r = await gql("mutation($id: ID!, $args: Map) { runPluginOperation(plugin_id: $id, args: $args) }", { id, args: args2 });
      if (r.runPluginOperation == null) throw new Error("No answer");
      if (r.runPluginOperation.error) throw new Error(r.runPluginOperation.error);
    });
  }

  const testPage = async ([name, target]) => {
    const { page, problems, close } = await open(browser, target, ids);
    if (name === "player" && !problems.length) {
      await mustPlay(page).then(() => mustBlur(page)).catch((e) => problems.push(e.message.split("\n")[0]));
    }
    if (name === "redtok" && opt.online) await mustLoadFeed(page).catch((e) => problems.push(e.message.split("\n")[0]));
    if (!problems.length) problems.push(...await readableTexts(page));
    result(`page: ${name}`, problems);
    if (problems.length) await screenshot(page, path.join(OUT, `failed-${name}.png`));
    await close();
  };
  // four pages at a time
  const todo = Object.entries(PAGES);
  await Promise.all([1, 2, 3, 4].map(async () => {
    while (todo.length) await testPage(todo.shift());
  }));
  return failed;
}

async function mustPlay(page) {
  await page.evaluate(() => {
    const v = document.querySelector("#overlay-root video");
    v.muted = true;
    return v.play();
  });
  await page.waitForFunction(() => document.querySelector("#overlay-root video").currentTime > 1, null, { timeout: 15000 })
    .catch(() => { throw new Error("The video doesn't play"); });
}

// The sample video is a test pattern with hard edges: in the screenshot no two neighbouring pixels may differ much
async function mustBlur(page) {
  await page.evaluate(() => document.querySelector("#overlay-root video").pause());
  const png = (await capture(page)).toString("base64");
  const sharpest = await page.evaluate(async (data) => {
    const img = new Image();
    img.src = "data:image/png;base64," + data;
    await img.decode();
    const c = new OffscreenCanvas(img.width, img.height).getContext("2d");
    c.drawImage(img, 0, 0);
    const v = document.querySelector("#overlay-root video").getBoundingClientRect();
    // a strip in the upper part of the video, clear of the play button and the controls
    const { data: p } = c.getImageData(v.x + v.width * 0.1, v.y + v.height * 0.3, v.width * 0.8, 1);
    let max = 0;
    for (let i = 4; i < p.length; i++) if (i % 4 < 3) max = Math.max(max, Math.abs(p[i] - p[i - 4]));
    return max;
  }, png);
  if (sharpest > 30) throw new Error("The player is not blurred in screenshots");
}

// Sample titles and descriptions that TEXTS doesn't cover
async function readableTexts(page) {
  await capture(page);
  const found = await page.evaluate(([texts, sample]) => {
    const list = new Set();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const { data, parentElement: el } = walker.currentNode;
      if (new RegExp(sample).test(data) && !el.closest(texts + ", script, style")) list.add(`<${el.localName} class="${el.className}">: ${data.trim()}`);
    }
    return [...list];
  }, [TEXTS, SAMPLE_TEXT.source]);
  return found.map((f) => "Title or description not blurred in screenshots (add it to TEXTS in browser.cjs) " + f);
}

async function mustLoadFeed(page) {
  await page.waitForFunction(() => [...document.querySelectorAll("video")].some((v) => v.readyState >= 2), null, { timeout: 30000 })
    .catch(() => { throw new Error("No RedGifs video loaded (is redgifs.com reachable?)"); });
}

async function main() {
  const [command, ...names] = positionals;
  if (command === "shot" && !names.length) {
    console.log("Pages: " + Object.keys(PAGES).join(", "));
    console.log(`Or any address in Stash, for example: dev shot "${UI}settings/interface"`);
    return 0;
  }
  const unknown = names.find((n) => !PAGES[n] && !n.startsWith("/"));
  if (unknown) throw new Error(`Unknown page "${unknown}". "dev shot" lists the pages.`);

  // Chromium's own sandbox doesn't work inside a container with Docker's defaults
  const browser = await chromium.launch({
    executablePath: "/usr/bin/chromium",
    args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required"],
  });
  try {
    if (command === "smoke") return await smoke(browser);
    return await shots(browser, command === "shots" ? Object.keys(PAGES) : names);
  } finally {
    await browser.close();
  }
}

main().then((failed) => {
  if (failed) console.log(`\n${failed} failed`);
  process.exit(failed ? 1 : 0);
}, (e) => {
  console.error(e.message);
  process.exit(1);
});
