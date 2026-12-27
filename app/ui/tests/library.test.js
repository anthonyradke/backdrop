"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { load } = require("./load");

// Stub IPC before loading the same classic scripts as the library. Keep the initial
// state request pending so the model and selection tests need no DOM or native app.
function fixture() {
  const ctx = load(["i18n.js", "library.js", "app.js"], {
    __TAURI__: {
      core: { convertFileSrc: () => "", invoke: () => new Promise(() => {}) },
      event: { listen() {} }, window: { getCurrentWindow: () => ({}) },
    },
    document: { querySelector() {}, addEventListener() {} },
    addEventListener() {},
  });
  const lib = vm.runInContext(`({ S, library, shownEntries, heroItem, pickRange, pickedIds, prunePicks,
    tileWindow, tileHtml, acceptState, acceptPart, setConfig })`, ctx);
  lib.S.state = {
    items: [
      { id: "a", name: "Night 10", size: 12, kind: "video", codec: "h264", width: 3840, height: 2160, added: 30 },
      { id: "b", name: "Day", size: 65, kind: "scene", cost: { level: "heavy" }, tags: ["Sky"], added: 20 },
      { id: "c", name: "Night 2", size: 41, kind: "image", width: 1080, height: 1920, added: 40 },
      { id: "d", name: "Day 3", size: 1, kind: "web", workshop: "123456", added: 10 },
    ],
    displays: [{ item: "a", primary: true }, { item: "a" }],
    config: { rotation: { pool: ["c", "a", "deleted", "a"] } },
  };
  return { ...lib, ids: () => Array.from(lib.shownEntries(), (e) => e.id) };
}

test("library order and counts are cached per snapshot and count each wallpaper once", () => {
  const { S, library, shownEntries, ids } = fixture();
  const index = library();
  assert.deepEqual(ids(), ["c", "a", "b", "d"]);
  assert.equal(shownEntries(), shownEntries());
  assert.equal(index.counts.live, 1);
  assert.equal(index.counts.rotation, 2);
  assert.equal(index.live.get("a").length, 2);
  S.filter = "live";
  assert.deepEqual(ids(), ["a"]);
  S.filter = "rotation";
  assert.deepEqual(ids(), ["c", "a"]);
  assert.equal(library(), index);
  S.state = { ...S.state, config: { rotation: { pool: ["d"] } } };
  assert.notEqual(library(), index);
  assert.deepEqual(ids(), ["d"]);
});

test("display events refresh the live filter without rebuilding the library", () => {
  const { S, library, ids, prunePicks } = fixture();
  const index = library();
  S.filter = "live";
  assert.deepEqual(ids(), ["a"]);
  S.picked.add("a");
  index.setDisplays([{ item: "c" }, { item: "c" }, { item: "stale" }]);
  prunePicks();
  assert.equal(library(), index);
  assert.deepEqual(ids(), ["c"]);
  assert.equal(index.counts.live, 1);
  assert.equal(index.live.get("c").length, 2);
  assert.equal(S.picked.size, 0);
});

test("pause updates live badges without re-filtering results", () => {
  const { S, library } = fixture();
  const index = library();
  S.filter = "live";
  const before = index.results(S);
  const paused = S.state.displays.map((d) => ({ ...d, status: "paused" }));
  assert.equal(index.setDisplays(paused), false);
  assert.equal(index.results(S), before);
  assert.equal(index.live.get("a")[0].status, "paused");
  assert.equal(index.setDisplays(paused.map((d) => ({ ...d, name: "Renamed" }))), true);
  assert.notEqual(index.results(S), before);
});

test("configuration changes reuse search and ordering and refresh only affected rotation lists", () => {
  const { S, library, shownEntries, setConfig, ids, prunePicks } = fixture();
  S.query = "night";
  S.filter = "rotation";
  const index = library();
  const rows = shownEntries();
  const text = index.text;
  const before = index.rotation;
  assert.deepEqual(ids(), ["c", "a"]);
  assert.equal(index.displayPool("one").size, 0);
  setConfig({ config: { rotation: { pool: [...S.state.config.rotation.pool], displayPools: { one: ["a"] } } } });
  assert.equal(library(), index);
  assert.equal(index.rotation, before);
  assert.equal(shownEntries(), rows);
  assert.ok(index.displayPool("one").has("a"));
  S.picked.add("c");
  setConfig({ config: { rotation: { pool: ["a", "a", "deleted"] } } });
  prunePicks();
  assert.equal(index.displayPool("one").size, 0);
  assert.equal(index.counts.rotation, 1);
  assert.equal(index.text, text);
  assert.equal(S.picked.size, 0);
  assert.deepEqual(ids(), ["a"]);
  setConfig({ lang: "de", config: S.state.config });
  assert.notEqual(library(), index, "changing language invalidates translated search labels");
});

test("settings survive early delivery, late full snapshots and unrelated playback changes", () => {
  const { S, acceptPart, acceptState, setConfig } = fixture();
  const base = S.state;
  S.state = null;
  const settings = (revision, pool) => ({ revision, lang: "en", config: { rotation: { pool } } });
  assert.equal(acceptPart("config", settings(4, ["d"])), false);
  assert.ok(acceptState({ ...base, revision: 1 }));
  assert.deepEqual(S.state.config.rotation.pool, ["d"]);
  const next = settings(7, ["a"]);
  assert.ok(acceptPart("config", next));
  setConfig(next);
  assert.equal(acceptPart("config", settings(6, ["c"])), false);
  assert.ok(acceptPart("playback", { revision: 8, paused: true, displays: [] }));
  assert.ok(acceptState({ ...base, revision: 5, items: base.items.slice(0, 2) }));
  assert.equal(S.state.items.length, 2);
  assert.deepEqual(S.state.config.rotation.pool, ["a"]);
  assert.equal(S.state.paused, true);
  assert.ok(acceptState({ ...base, ...settings(9, ["b"]) }));
  assert.equal(acceptPart("config", settings(8, [])), false);
  assert.deepEqual(S.state.config.rotation.pool, ["b"]);
});

test("name, size, resolution and date sort leave the original item order intact", () => {
  const { S, ids } = fixture();
  S.sort = "name";
  assert.deepEqual(ids(), ["b", "d", "c", "a"]);
  S.sort = "size";
  assert.deepEqual(ids(), ["b", "c", "a", "d"]);
  S.sort = "pixels";
  assert.deepEqual(ids(), ["a", "c", "b", "d"]);
  S.sort = "oldest";
  assert.deepEqual(ids(), ["d", "b", "a", "c"]);
  assert.deepEqual(S.state.items.map((e) => e.id), ["a", "b", "c", "d"]);
});

test("search combines words with type, cost, tags, Workshop id and media facts", () => {
  const { S, ids } = fixture();
  for (const query of ["4K   NIGHT h264", "H.264  3840x2160", "video 10"]) {
    S.query = query;
    assert.deepEqual(ids(), ["a"]);
  }
  S.query = "1080p";
  assert.deepEqual(ids(), ["c"]);
  S.query = "123456";
  assert.deepEqual(ids(), ["d"]);
  S.cost = "heavy";
  assert.deepEqual(ids(), []);
  S.query = "sky";
  assert.deepEqual(ids(), ["b"]);
  S.cost = "unknown";
  S.query = "";
  S.filter = "image";
  assert.deepEqual(ids(), ["c"]);
});

test("saving a preview updates resolution search and sort without rebuilding the index", () => {
  const { S, library, ids } = fixture();
  const index = library();
  S.sort = "pixels";
  S.query = "4K";
  assert.deepEqual(ids(), ["a"]);
  assert.equal(index.previewSaved("deleted", 800, 600), false);
  assert.ok(index.previewSaved("c", 800, 600));
  assert.equal(index.byId.get("c").width, 1080);
  assert.ok(index.previewSaved("d", 4096, 2160));
  assert.ok(index.byId.get("d").poster && index.byId.get("d").thumb);
  assert.equal(library(), index);
  assert.deepEqual(ids(), ["d", "a"]);
  index.previewSaved("b");
  assert.equal(index.byId.get("b").width, undefined);
});

test("range selection follows sort order and excludes items hidden by a later state update", () => {
  const { S, pickRange, pickedIds, prunePicks, heroItem } = fixture();
  S.sort = "size";
  S.anchor = "a";
  pickRange("a", "b");
  assert.deepEqual([...pickedIds()], ["b", "c", "a"]);
  S.filter = "rotation";
  prunePicks();
  assert.equal(S.anchor, "a");
  assert.deepEqual([...S.picked], ["c", "a"]);
  S.state = { ...S.state, config: { rotation: { pool: ["c"] } } };
  assert.deepEqual([...pickedIds()], ["c"]);
  prunePicks();
  assert.equal(S.anchor, null);
  assert.deepEqual([...S.picked], ["c"]);
  S.sel = "a";
  assert.equal(heroItem().id, "c");
  S.query = "nothing";
  assert.equal(heroItem(), null);
});

test("grid windows are bounded, include partial rows, and keep the full scroll height", () => {
  const { tileWindow } = fixture();
  for (const columns of [1, 3, 12]) {
    for (const n of [0, 1, 6, 127, 10_001]) {
      const stride = 183, height = 651;
      const rows = Math.ceil(n / columns);
      for (const top of [0, 34, 709, 4090, 2_000_000]) {
        const { start, end, before, after } = tileWindow(n, columns, stride, top, height);
        assert.equal(start % columns, 0);
        assert.ok(0 <= start && start <= end && end <= n);
        assert.ok(end - start <= columns * (Math.ceil(height / stride) + 5));
        assert.equal(before + Math.ceil((end - start) / columns) * stride + after, rows * stride);
        if (top + height >= rows * stride) assert.equal(end, n);
        if (top < stride) assert.equal(start, 0);
      }
    }
  }
});
