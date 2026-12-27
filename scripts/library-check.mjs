// Exercise the actual library window with synthetic IPC data and local thumbnails.
// Use --ui to run the same checks on a different checkout. No Steam or user library access.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: {
  ui: { type: "string", default: fileURLToPath(new URL("../app/ui", import.meta.url)) },
  modules: { type: "string", default: process.cwd() },
  channel: { type: "string", default: "msedge" },
  items: { type: "string", default: "3000" },
  runs: { type: "string", default: "9" },
  benchmark: { type: "boolean" },
} });
const count = Number(values.items), runs = Number(values.runs);
assert(Number.isSafeInteger(count) && count >= 20 && Number.isSafeInteger(runs) && runs > 0);
const { chromium } = createRequire(path.resolve(values.modules, "x.js"))("playwright-core");
const browser = await chromium.launch({ channel: values.channel, headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1120, height: 740 }, offline: true });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.addInitScript((n) => {
    const items = Array.from({ length: n }, (_, i) => ({
      id: i.toString(16).padStart(16, "0"), name: (i % 2 ? "Ocean " : "Forest ") + i,
      kind: ["video", "image", "scene", "web"][i % 4], file: ["media.mp4", "media.jpg", "scene.pkg", "wallpaper.zip"][i % 4],
      width: i % 8 ? 1920 : 3840, height: i % 8 ? 1080 : 2160, codec: i % 4 ? null : "h264",
      size: (i + 1) * 100000, added: 1800000000 - i, tags: [], thumb: true, poster: true,
      cost: i % 4 === 2 ? { level: "heavy", fps: 19, ms: 11, dropped: 0 } : null,
    }));
    const state = {
      items, version: "1.0.0", platform: "windows", lang: "en", paused: false,
      workshop: { pending: [], inLibrary: {}, hidden: { items: [], creators: [] }, genres: [] },
      config: { fit: "cover", muted: true, speed: 1, sceneFps: 30, rotation: { pool: items.filter((_, i) => !(i % 3)).map((e) => e.id) } },
      displays: [{ key: "one", name: "Display", status: "playing", primary: true, item: items[0].id, x: 0, y: 0, width: 1920, height: 1080 }],
    };
    const update = { current: "1.0.0" };
    const events = {};
    window.fixture = { state, events, update, thumbs: [], edits: [], renames: [] };
    window.confirm = (msg) => { window.fixture.confirmed = msg; return false; };
    window.__TAURI__ = {
      window: { getCurrentWindow: () => ({}) }, event: { listen: (name, fn) => { events[name] = fn; } },
      core: {
        convertFileSrc: () => "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==#",
        invoke: async (name, args) => {
          if (name === "get_state") return state;
          if (name === "update_state") return update;
          if (name === "save_thumb") {
            window.fixture.thumbs.push({ id: args.id, width: args.width, height: args.height,
              jpeg: [args.data, args.poster].every((v) => v.startsWith("data:image/jpeg;base64,")) });
          }
          if (name === "set_in_display_rotation") window.fixture.edits.push(args);
          if (name === "rename_item") window.fixture.renames.push(args);
          if (name === "update_settings") {
            state.config = { ...state.config, ...args.patch };
            events.config({ payload: { config: state.config, lang: state.lang } });
          }
          return null;
        },
      },
    };
  }, count);
  await page.goto(pathToFileURL(path.resolve(values.ui, "index.html")).href);
  assert.deepEqual(errors, []);
  await page.waitForSelector(".grid .tile");
  const report = await page.evaluate((runs) => {
    const { state, events, update } = window.fixture;
    const median = (values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
    // Include style and layout in each sample, exclude IPC delivery and thumbnail decoding.
    const sample = (fn) => {
      const times = [];
      for (let i = 0; i <= runs; i++) {
        const start = performance.now();
        fn(i);
        document.querySelector(".grid-wrap").scrollHeight;
        if (i) times.push(performance.now() - start);
      }
      return median(times);
    };
    const query = (text) => {
      const input = document.querySelector("#search");
      input.value = text;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const tiles = document.querySelectorAll(".grid .tile").length;
    const select = sample((i) => document.querySelectorAll(".grid .tile")[i % 2].click());
    const progress = sample((i) => events.update({ payload: { ...update, progress: i } }));
    const search = sample((i) => query(i % 2 ? "forest" : "ocean"));
    query("");
    const refresh = sample((i) => events.state({ payload: { ...state, paused: Boolean(i % 2), items: state.items.slice() } }));
    const playback = sample((i) => {
      const paused = Boolean(i % 2);
      const displays = state.displays.map((d) => ({ ...d, status: paused ? "paused" : "playing" }));
      if (events.playback) events.playback({ payload: { paused, displays } });
      else events.state({ payload: { ...state, paused, displays, items: state.items.slice() } });
    });
    const setting = sample((i) => {
      const rotation = { ...state.config.rotation, pool: state.config.rotation.pool.slice() };
      const config = { ...state.config, rotation, muted: Boolean(i % 2) };
      if (events.config) events.config({ payload: { config, lang: state.lang } });
      else events.state({ payload: { ...state, config, items: state.items.slice() } });
    });
    return { tiles, medianMs: { select, progress, search, refresh, playback, setting } };
  }, runs);
  console.log(JSON.stringify({ browser: browser.version(), count, runs, ...report }, null, 2));
  assert.deepEqual(errors, []);
  if (!values.benchmark) {
    const id = (i) => i.toString(16).padStart(16, "0");
    const grid = page.locator("[data-library-grid]");
    const search = page.locator("#search");
    const wrap = page.locator(".grid-wrap");
    const first = grid.locator(".tile").first();
    const last = grid.locator(".tile").last();
    assert.ok(report.tiles < 50);
    assert.equal(await first.getAttribute("data-id"), id(0));
    await first.click();
    // Full events can finish serializing after a later pause, setting or conversion update.
    await page.evaluate(() => {
      const { state, events } = window.fixture;
      const items = state.items.slice();
      items[0] = { ...items[0], codec: "hevc" };
      const snapshot = (revision) => ({ ...state, revision, items, converting: {}, workshop: { ...state.workshop, progress: {} } });
      events.state({ payload: snapshot(1) });
      events.playback({ payload: { revision: 5, paused: true, displays: state.displays.map((d) => ({ ...d, status: "paused" })) } });
      events.transfers({ payload: { revision: 6, converting: { [items[0].id]: 73 }, downloads: {} } });
      const config = { ...state.config, rotation: { pool: [items[1].id] } };
      events.config({ payload: { revision: 7, config, lang: state.lang } });
      events.state({ payload: snapshot(2) });
      events.config({ payload: { revision: 3, config: state.config, lang: state.lang } });
      events.playback({ payload: { revision: 3, paused: false, displays: state.displays } });
      events.transfers({ payload: { revision: 4, converting: {}, downloads: {} } });
    });
    assert.equal(await first.locator(".dot.paused").count(), 1);
    assert.equal(await first.locator(".t-meta [title]").count(), 0);
    assert.equal(await grid.locator(".tile").nth(1).locator(".t-meta [title]").count(), 1);
    assert.equal(await page.locator("#live .dot.paused").count(), 1);
    assert.match(await page.locator(".side .warn").textContent(), /73%/);
    await page.evaluate(() => {
      const { state, events } = window.fixture;
      events.state({ payload: { ...state, revision: 8, converting: {} } });
      events.state({ payload: { ...state, revision: 7, items: [] } });
    });
    assert.equal(await first.locator(".dot.playing").count(), 1);
    assert.equal(await first.locator(".t-meta [title]").count(), 1);
    assert.equal(await page.locator(".side .warn").count(), 0);
    for (const status of ["paused", "playing"]) {
      await page.evaluate((status) => {
        const { events, state } = window.fixture;
        events.playback({ payload: { paused: status === "paused", displays: state.displays.map((d) => ({ ...d, status })) } });
      }, status);
      assert.equal(await first.locator(`.pill.tl .dot.${status}`).count(), 1);
      assert.equal(await page.locator(`#screens .dot.${status}`).count(), 1);
    }
    await first.focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(await page.evaluate(() => document.activeElement.dataset.id), id(1));
    await page.evaluate(() => {
      const { state, events } = window.fixture;
      const added = { ...state.items[0], id: "ffffffffffffffff", name: "New", added: 1900000000 };
      events.state({ payload: { ...state, items: [added, ...state.items] } });
    });
    assert.equal(await page.evaluate(() => document.activeElement.dataset.id), id(1));
    await page.keyboard.press("Delete");
    assert.ok(await page.evaluate(() => window.fixture.confirmed.includes(window.fixture.state.items[1].name)));
    await page.evaluate(() => window.fixture.events.state({ payload: { ...window.fixture.state } }));
    await page.keyboard.press("End");
    assert.equal(await page.evaluate(() => document.activeElement.dataset.id), id(count - 1));
    await page.keyboard.press("Delete");
    assert.ok(await page.evaluate(() => window.fixture.confirmed.includes(window.fixture.state.items.at(-1).name)));
    await page.keyboard.press("Enter");
    assert.equal(await page.locator(".name-in").getAttribute("data-id"), id(count - 1));
    await page.keyboard.press("Home");
    assert.equal(await page.evaluate(() => document.activeElement.dataset.id), id(0));
    await page.keyboard.press("Control+f");
    assert.equal(await page.evaluate(() => document.activeElement.id), "search");
    await search.fill("forest 4K H.264");
    assert.equal(await grid.locator(".tile").first().getAttribute("data-id"), id(0));
    assert.equal(await grid.locator(".tile").nth(1).getAttribute("data-id"), id(8));
    await page.keyboard.press("Enter");
    await page.keyboard.press("Control+a");
    assert.equal(await page.locator(".side-title").textContent(), `${Math.ceil(count / 8)} selected`);
    await page.keyboard.press("Escape");
    await search.fill("");
    await page.locator("#library-cost").selectOption("heavy");
    assert.equal(await first.getAttribute("data-id"), id(2));
    await search.fill("missing item");
    assert.equal(await grid.count(), 0);
    assert.equal(await page.locator("[data-act=remove]").count(), 0);
    await page.locator("[data-act=clearFilters]").click();
    assert.equal(await page.locator("#library-cost").inputValue(), "all");
    assert.equal(await search.inputValue(), "");
    await page.locator("#library-sort").selectOption("size");
    assert.equal(await first.getAttribute("data-id"), id(count - 1));
    await page.locator("#library-sort").selectOption("newest");
    await first.click();
    await page.locator("#library-cost").selectOption("unknown");
    await page.locator(".name-in").fill("Edited title");
    await page.evaluate(() => {
      const { state, events } = window.fixture;
      const items = state.items.slice();
      items[0] = { ...items[0], cost: { level: "medium", ms: 4, fps: 30, dropped: 0 } };
      events.state({ payload: { ...state, items } });
    });
    await search.focus();
    assert.equal(await page.locator(".name-in").getAttribute("data-id"), id(1));
    assert.equal(await page.locator(".name-in").inputValue(), "Ocean 1");
    assert.ok(await page.evaluate(() => window.fixture.renames.every((r) => r.id === window.fixture.state.items[0].id)));
    await page.evaluate(() => window.fixture.events.state({ payload: { ...window.fixture.state } }));
    await page.locator("#library-cost").selectOption("all");
    await first.click({ modifiers: ["Control"] });
    await page.locator("#library-filter").selectOption("video");
    await grid.locator(".tile").nth(2).click({ modifiers: ["Shift"] });
    assert.equal(await page.locator(".side-title").textContent(), "3 selected");
    await page.keyboard.press("Escape");
    await page.locator("#library-filter").selectOption("live");
    await first.click({ modifiers: ["Control"] });
    await page.evaluate(() => {
      const { state, events } = window.fixture;
      events.playback({ payload: { paused: false, displays: [{ ...state.displays[0], item: state.items[4].id }] } });
    });
    assert.equal(await first.getAttribute("data-id"), id(4));
    assert.equal(await first.getAttribute("aria-pressed"), "false");
    assert.equal(await page.locator("[data-act=pickDelete]").isDisabled(), true);
    await page.keyboard.press("Escape");
    await page.evaluate(() => {
      const { state, events } = window.fixture;
      events.playback({ payload: { paused: false, displays: state.displays } });
    });
    assert.equal(await first.getAttribute("data-id"), id(0));
    await page.locator("#library-filter").selectOption("rotation");
    await first.click({ modifiers: ["Control"] });
    await grid.locator(".tile").nth(2).click({ modifiers: ["Shift"] });
    assert.equal(await page.locator(".side-title").textContent(), "3 selected");
    await page.evaluate(() => {
      const { state, events } = window.fixture;
      state.config = { ...state.config, rotation: { ...state.config.rotation, pool: state.config.rotation.pool.slice(1) } };
      events.config({ payload: { config: state.config, lang: state.lang } });
    });
    assert.equal(await page.locator(".side-title").textContent(), "2 selected");
    await page.evaluate(() => {
      const { state, events } = window.fixture;
      state.displays.push({ ...state.displays[0], key: "two", name: "Vertical display", primary: false });
      state.config.rotation.perDisplay = true;
      state.config.rotation.displayPools = { one: [state.items[3].id], two: [state.items[3].id, state.items[6].id] };
      events.state({ payload: { ...state } });
    });
    const display = (key) => page.locator(`[data-act="displayRotation"][data-display="${key}"]`);
    assert.equal(await display("one").getAttribute("aria-pressed"), "mixed");
    assert.equal(await display("two").getAttribute("aria-pressed"), "true");
    await display("one").click();
    await display("two").click();
    assert.deepEqual(await page.evaluate(() => window.fixture.edits), [
      { ids: [id(3), id(6)], display: "one", on: true },
      { ids: [id(3), id(6)], display: "two", on: false },
    ]);
    await page.keyboard.press("Escape");
    await page.locator("#library-filter").selectOption("all");
    const settle = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    if (count >= 200) {
      await page.setViewportSize({ width: 1800, height: 780 });
      await settle();
      await wrap.evaluate((el) => { el.scrollTop = el.scrollHeight * 0.7; });
      await settle();
      const anchor = await wrap.evaluate((el) => {
        const top = el.getBoundingClientRect().top;
        return [...el.querySelectorAll(".tile")].find((t) => t.getBoundingClientRect().bottom > top + 20).dataset.id;
      });
      await page.setViewportSize({ width: 780, height: 550 });
      await settle();
      await grid.locator(`[data-id="${anchor}"]`).waitFor({ state: "attached" });
      assert.ok(await wrap.evaluate((el, id) => {
        const tile = el.querySelector(`[data-id="${id}"]`).getBoundingClientRect();
        const box = el.getBoundingClientRect();
        return tile.bottom > box.top && tile.top < box.bottom;
      }, anchor), "a narrower window keeps the first visible wallpaper in view");
    }
    for (const [width, height, lang] of [[780, 520, "de"], [1120, 740, "es"], [1920, 1080, "zh-Hans"], [1120, 740, "en"]]) {
      await page.setViewportSize({ width, height });
      await page.evaluate((lang) => {
        const { state, events } = window.fixture;
        events.config({ payload: { config: state.config, lang } });
      }, lang);
      await wrap.evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await page.waitForFunction((id) => document.querySelector(".grid .tile:last-child")?.dataset.id === id, id(count - 1));
      assert.ok(await last.isVisible());
      const layout = await page.evaluate(() => {
        const wrap = document.querySelector(".grid-wrap").getBoundingClientRect();
        const end = document.querySelector(".grid .tile:last-child").getBoundingClientRect();
        const top = document.querySelector(".top");
        const tools = document.querySelector(".library-tools");
        return { visible: end.top < wrap.bottom && end.bottom > wrap.top,
          header: top.scrollWidth <= top.clientWidth, tools: tools.scrollWidth <= tools.clientWidth };
      });
      assert.deepEqual(layout, { visible: true, header: true, tools: true }, JSON.stringify({ width, lang, layout }));
      await wrap.evaluate((el) => { el.scrollTop = 0; });
      await page.waitForFunction(() => document.querySelector(".grid .tile")?.dataset.id === "0000000000000000");
    }
    await page.locator('[data-tab="settings"]').click();
    await page.locator('[data-act="sceneFps"][data-v="15"]').click();
    assert.equal(await page.evaluate(() => window.fixture.state.config.sceneFps), 15);
    assert.equal(await page.locator('[data-act="sceneFps"].on').textContent(), "15 fps");
    await page.evaluate(() => window.fixture.events.update({ payload: { current: "1.0.0", progress: 47 } }));
    assert.match(await page.locator("#settings-update button").textContent(), /47%/);
    assert.match(await page.locator("#upd").textContent(), /47%/);
    await page.locator('[data-tab="library"]').click();
    assert.equal(await first.getAttribute("data-id"), id(0));
    await page.evaluate(() => window.fixture.events.state({ payload: { ...window.fixture.state, items: [] } }));
    assert.equal(await grid.count(), 0);
    assert.ok(await page.locator(".welcome").isVisible());
    await page.evaluate(() => window.fixture.events.state({ payload: { ...window.fixture.state } }));
    assert.equal(await first.getAttribute("data-id"), id(0));
    // A second state during decoding must not enqueue the active image again.
    await page.evaluate(() => {
      const { state, events } = window.fixture;
      const items = state.items.slice();
      items[1] = { ...items[1], thumb: false, poster: false, width: null, height: null };
      const displays = [{ ...state.displays[0], item: items[1].id }];
      events.state({ payload: { ...state, displays, items } });
      events.state({ payload: { ...state, displays, items: items.map((item) => ({ ...item })) } });
    });
    await page.waitForFunction(() => window.fixture.thumbs.length);
    await settle();
    assert.deepEqual(await page.evaluate(() => window.fixture.thumbs), [{ id: id(1), width: 1, height: 1, jpeg: true }]);
    assert.equal(await grid.locator(`[data-id="${id(1)}"] img`).count(), 1);
    assert.equal(await page.locator("#screens .art img").count(), 1);
    const missing = grid.locator(`[data-id="${id(5)}"] img`);
    await missing.dispatchEvent("error");
    await page.waitForFunction(() => window.fixture.thumbs.length === 2);
    await settle();
    assert.equal(await page.evaluate(() => window.fixture.thumbs[1].id), id(5));
    assert.ok((await missing.getAttribute("src")).match(/\?v=[1-9]\d*$/));
    await search.fill("ocean 1x1");
    assert.equal(await first.getAttribute("data-id"), id(1));
    assert.deepEqual(errors, []);
    console.log("Library scrolling, filtering, keyboard, selection, settings and thumbnail checks passed.");
  }
} finally {
  await browser.close();
}
