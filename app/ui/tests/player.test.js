"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { flush, player, params } = require("./player-harness.js");

test("an update during initialization wins over a stale assignment", async () => {
  const init = Promise.withResolvers();
  const h = player({ invoke: (name) => name === "player_init" ? init.promise : null });
  await flush();
  assert.equal(h.requests("player_init").length, 1);
  h.show(params("video"));
  init.resolve(params("web"));
  await flush();
  assert.deepEqual(h.nodes.map((n) => n.tagName), ["VIDEO"]);
});

test("video only needs a cost timer, and pause stops all periodic work", async () => {
  const h = player(), p = params("video");
  h.show(p);
  const [v] = h.nodes;
  v.emit("loadeddata");
  h.time.frame();
  await flush();
  for (let i = 0; i < 3; i++) {
    v.quality.totalVideoFrames += 600;
    v.quality.droppedVideoFrames += 6;
    await h.time.advance(20000);
  }
  assert.equal(h.time.counts.timers, 3);
  assert.equal(h.requests("player_stats").length, 3);
  assert.equal(h.requests("player_stats")[0].fps, 30);
  assert.equal(h.requests("player_stats")[0].dropped, 0.01);
  h.show({ ...p, volume: 0.2, speed: 1.5 });
  assert.equal(v.plays, 1);
  assert.equal(v.playbackRate, 1.5);
  assert.equal(v.volume, 0.2);
  h.show({ ...p, paused: true });
  assert.equal(h.time.timers.size, 0);
  await h.time.advance(60000);
  assert.ok(v.paused);
  h.show(p);
  assert.equal(v.plays, 2);
  v.quality.totalVideoFrames += 600;
  await h.time.advance(20000);
  assert.equal(h.requests("player_stats").at(-1).fps, 30);
  assert.equal(h.shades.writes, 1);
});

test("a stale play refusal cannot restart or mute a resumed or replaced player", async () => {
  const first = Promise.withResolvers(), retry = Promise.withResolvers();
  const h = player({ play: (v) => v.plays === 1 ? first.promise : v.plays === 2 ? retry.promise : undefined });
  const p = params("video", { muted: false, fallback: "http://loopback/" });
  h.show(p);
  const [v] = h.nodes;
  h.show({ ...p, paused: true });
  h.show(p);
  first.reject({ name: "NotAllowedError" });
  await flush();
  assert.equal(v.plays, 2);
  assert.equal(v.muted, false);
  retry.reject({ name: "NotAllowedError" });
  await flush();
  assert.equal(v.plays, 3);
  assert.equal(v.muted, true);
  v.emit("error");
  assert.equal(v.src, "http://loopback/video/wallpaper");
  assert.equal(v.plays, 4);
  assert.equal(v.muted, false);
  h.show(params("image"));
  v.emit("error");
  assert.equal(v.src, undefined);
  assert.equal(v.releases, 1);
  assert.equal(h.requests("player_log").length, 1);
});

test("the next resume restores sound after a muted autoplay retry", async () => {
  const h = player({ play: (v) => v.plays === 1 ? Promise.reject({ name: "NotAllowedError" }) : undefined });
  const p = params("video", { muted: false });
  h.show(p);
  await flush();
  const [v] = h.nodes;
  assert.equal(v.muted, true);
  h.show({ ...p, paused: true });
  h.show(p);
  await flush();
  assert.equal(v.plays, 3);
  assert.equal(v.muted, false);
});

test("a slow switch holds one paused picture and immediately releases superseded loads", async () => {
  const h = player();
  h.show(params("video"));
  const [first] = h.nodes;
  first.emit("loadeddata");
  h.time.frame();
  for (let i = 0; i < 30; i++) {
    h.show(params("video", { src: i + "/clip.mp4" }));
    await h.time.advance(100);
    assert.equal(h.nodes.length, 2);
    assert.ok(first.paused);
  }
  const last = h.nodes.at(-1);
  assert.equal(h.created.filter((v) => v.releases === 1).length, 29);
  last.emit("loadeddata");
  h.time.frame();
  assert.ok(last.classList.has("on"));
  await h.time.advance(650);
  assert.equal(h.nodes.length, 2);
  await h.time.advance(50);
  assert.deepEqual(h.nodes, [last]);
  assert.equal(first.releases, 1);
});

test("plain scenes don't poll the cursor and input-dependent scenes keep the 50 ms cadence", async () => {
  const h = player();
  h.show(params("scene"));
  await flush();
  h.time.frame();
  await h.time.advance(60000);
  assert.equal(h.time.counts.timers, 3);
  assert.equal(h.requests("cursor_position").length, 0);
  const active = player({ loadScene(s) { s.wantsPointer = true; }, invoke: (name) => name === "cursor_position" ? [960, -50, true] : null });
  active.show(params("scene"));
  await flush();
  await active.time.advance(1000);
  const { pointers } = active.nodes[0].scene;
  assert.equal(pointers.length, 20);
  assert.deepEqual(pointers[0], [0.5, 0, true]);
});

test("a frame limit change keeps the scene and starts a fresh cost sample", async () => {
  const h = player(), p = params("scene", { sceneFps: 15 });
  h.show(p);
  await flush();
  const s = h.nodes[0].scene;
  assert.equal(s.fps, 15);
  s.stats = { frames: 225, ms: 225 };
  await h.time.advance(15000);
  h.show({ ...p, sceneFps: 60 });
  assert.equal(h.nodes[0].scene, s);
  assert.equal(s.fps, 60);
  assert.equal(s.stats.frames, 0);
  s.stats = { frames: 1200, ms: 600 };
  await h.time.advance(5000);
  assert.equal(h.requests("player_stats").length, 0);
  await h.time.advance(15000);
  assert.equal(h.requests("player_stats")[0].fps, 60);
});

test("still scenes have no recurring work and aren't counted as dropped frames", async () => {
  const h = player({ loadScene(s) { s.still = true; } });
  h.show(params("scene"));
  await flush();
  h.time.frame();
  await h.time.advance(60000);
  assert.equal(h.time.counts.timers, 0);
  assert.equal(h.requests("player_stats").length, 0);
});

test("IPC cannot pile up or deliver a pre-pause reply after resume", async () => {
  const hooks = new Map(["cursor_position", "audio_spectrum", "now_playing"].map((key) => [key, Promise.withResolvers()]));
  const h = player({
    loadScene(s) { s.wantsPointer = s.wantsAudio = s.wantsMedia = true; },
    invoke: (name) => hooks.get(name)?.promise,
  });
  const p = params("scene");
  h.show(p);
  await flush();
  const s = h.nodes[0].scene;
  await h.time.advance(6000);
  for (const key of hooks.keys()) assert.equal(h.requests(key).length, 1);
  h.show({ ...p, paused: true });
  assert.equal(h.time.timers.size, 0);
  h.show(p);
  hooks.get("cursor_position").resolve([1920, 1080, true]);
  hooks.get("audio_spectrum").resolve([1, 2]);
  hooks.get("now_playing").resolve({ track: "old" });
  await flush();
  assert.deepEqual([s.pointers.length, s.levels.length, s.tracks.length], [0, 0, 0]);
  await h.time.advance(2000);
  assert.deepEqual([s.pointers.length, s.levels.length, s.tracks.length], [40, 60, 1]);
});

test("a scene finishing after a switch is cleaned up without starting", async () => {
  const loading = Promise.withResolvers();
  const h = player({ loadScene: () => loading.promise });
  h.show(params("scene"));
  const [canvas] = h.nodes;
  h.show(params("video"));
  assert.ok(canvas.scene.opts.signal.aborted);
  assert.ok(canvas.scene.destroyed);
  loading.resolve();
  await flush();
  assert.equal(canvas.scene.running, false);
  assert.equal(h.nodes.length, 1);
  assert.equal(h.time.frames.size, 0);
});

test("a paused scene draws once after loading, and a GPU reset rebuilds once with current settings", async () => {
  const h = player();
  const p = params("scene", { paused: true });
  h.show(p);
  await flush();
  const [canvas] = h.nodes;
  assert.equal(canvas.scene.draws, 1);
  assert.ok(canvas.scene.paused);
  h.time.frame();
  assert.equal(h.time.timers.size, 0);
  h.show({ ...p, paused: false });
  canvas.emit("webglcontextlost");
  assert.equal(h.time.timers.size, 1);
  h.show({ ...p, speed: 2, paused: false });
  assert.ok(canvas.scene.paused);
  canvas.emit("webglcontextrestored");
  await flush();
  h.time.frame();
  await h.time.advance(5500);
  assert.equal(h.nodes.length, 1);
  assert.equal(h.created.length, 2);
  assert.equal(h.nodes[0].scene.speed, 2);
  assert.ok(canvas.scene.destroyed);
});

test("slow scenes capture once ready, retry an encoder failure and stop after a successful save", async () => {
  const loading = Promise.withResolvers();
  const h = player({
    loadScene: () => loading.promise,
    capture: (s) => { if (s.captures === 1) throw new Error("capture failed"); },
  });
  const p = params("scene", { capture: "scene" });
  h.show(p);
  await h.time.advance(15000);
  assert.equal(h.time.counts.timers, 0);
  loading.resolve();
  await flush();
  h.time.frame();
  await h.time.advance(4000);
  assert.equal(h.requests("save_frame").length, 0);
  await h.time.advance(4000);
  assert.equal(h.requests("save_frame")[0].id, "scene");
  h.show({ ...p, muted: false });
  await h.time.advance(10000);
  assert.equal(h.requests("save_frame").length, 1);
});

test("a video capture can be cancelled during decoding and re-requested for the same item", async () => {
  const h = player(), p = params("video", { capture: "clip", fallback: "http://loopback/" });
  h.show(p);
  h.nodes[0].emit("loadeddata");
  h.time.frame();
  await h.time.advance(2500);
  const first = h.created.at(-1);
  assert.equal(first.crossOrigin, "anonymous");
  h.show(params("image"));
  assert.equal(first.releases, 1);
  assert.equal(first.src, undefined);
  assert.equal(first.onseeked, null);
  first.emit("seeked");
  h.show(p);
  h.nodes.at(-1).emit("loadeddata");
  h.time.frame();
  await h.time.advance(2500);
  const grab = h.created.at(-1);
  assert.notEqual(first, grab);
  grab.duration = 1;
  grab.emit("loadedmetadata");
  assert.equal(grab.currentTime, 0.5);
  grab.emit("seeked");
  grab.emit("loadeddata");
  await flush();
  assert.equal(grab.releases, 1);
  assert.equal(h.requests("save_frame").length, 1);
  assert.equal(h.requests("save_frame")[0].id, "clip");
  assert.equal(h.requests("player_log").length, 0);
});

test("a canvas draw failure promptly falls back to loopback and releases both decoders", async () => {
  let draws = 0;
  const h = player({ draw() { if (!draws++) throw new Error("decode error"); } });
  h.show(params("video", { capture: "clip", fallback: "http://loopback/" }));
  h.nodes[0].emit("loadeddata");
  h.time.frame();
  await h.time.advance(2500);
  const first = h.created.at(-1);
  first.emit("seeked");
  await flush();
  const second = h.created.at(-1);
  assert.equal(first.releases, 1);
  assert.equal(second.src, "http://loopback/video/wallpaper");
  second.emit("loadeddata");
  await flush();
  assert.equal(second.releases, 1);
  assert.equal(h.requests("save_frame").length, 1);
  assert.equal(h.time.timers.size, 1);
});

test("a superseded 4K JPEG releases its decoder immediately and never reaches save_frame", async () => {
  let finish, encoded;
  const h = player({ encode(callback, canvas, type, quality) {
    finish = callback;
    encoded = [canvas.width, canvas.height, type, quality];
  } });
  h.show(params("video", { capture: "clip", fallback: "http://loopback/" }));
  h.nodes[0].emit("loadeddata");
  h.time.frame();
  await h.time.advance(2500);
  const grab = h.created.at(-1);
  grab.videoWidth = 7680;
  grab.videoHeight = 4320;
  grab.emit("seeked");
  assert.deepEqual(encoded, [3840, 2160, "image/jpeg", 0.9]);
  assert.equal(grab.releases, 1);
  assert.equal(h.requests("save_frame").length, 0);
  h.show(params("image"));
  finish({ type: "image/jpeg" });
  await flush();
  assert.equal(h.requests("save_frame").length, 0);
  assert.equal(h.created.filter((n) => n.tagName === "VIDEO").length, 2, "no stale loopback retry");
});

test("a failed save is attempted at most three times when the library cannot write a frame", async () => {
  const h = player({ invoke(name) { if (name === "save_frame") throw new Error("read only"); } });
  const p = params("scene", { capture: "id" });
  h.show(p);
  await flush();
  h.time.frame();
  await h.time.advance(40000);
  h.show({ ...p, speed: 2 });
  await h.time.advance(40000);
  assert.equal(h.requests("save_frame").length, 3);
  assert.equal(h.requests("player_log").length, 3);
});

test("a preview fetch for a failed scene is cancelled on replacement", async () => {
  const preview = Promise.withResolvers();
  let signal;
  const h = player({
    loadScene() { throw new Error("no WebGL"); },
    fetch: async (_, opts) => { signal = opts.signal; return { json: () => preview.promise }; },
  });
  h.show(params("scene"));
  await flush();
  assert.equal(signal.aborted, false);
  h.show(params("video"));
  assert.equal(signal.aborted, true);
  preview.resolve({ preview: "stale.png" });
  await flush();
  assert.deepEqual(h.nodes.map((n) => n.tagName), ["VIDEO"]);
});
