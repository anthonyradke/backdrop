"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { flush, player, params, webPage } = require("./player-harness.js");

test("HTML stays sandboxed, only the active frame can request data, and readiness sends settings once", async () => {
  const schema = Promise.withResolvers();
  const h = player({ fetch: async () => ({ json: () => schema.promise }) });
  const p = params("web", { web: "http://loopback/", properties: { intensity: 1 } });
  h.show(p);
  const [frame] = h.nodes;
  assert.equal(frame.attrs.sandbox, "allow-scripts allow-same-origin allow-forms allow-pointer-lock");
  assert.equal(frame.src, "http://loopback/web/wallpaper");
  h.shim({ contentWindow: {} }, { wantsAudio: true, wantsMedia: true, ready: true });
  assert.equal(h.time.timers.size, 1);
  h.shim(frame, { ready: true });
  frame.emit("load");
  h.time.frame();
  h.show({ ...p, properties: { intensity: 2 } });
  schema.resolve({ general: { properties: { intensity: { type: "slider", value: 0 } } } });
  await flush();
  assert.equal(frame.messages.length, 2);
  assert.equal(frame.messages[0].muted, true);
  assert.equal(frame.messages[1].data.intensity.value, 2);
  h.show({ ...p, properties: { intensity: 2 }, volume: 0.7 });
  await flush();
  assert.equal(frame.messages.length, 3);
  assert.equal(frame.messages[2].volume, 0.7);
  h.show(params("web", { src: "next/index.html" }));
  assert.equal(h.nodes[1].attrs.sandbox, "allow-scripts");
  assert.ok(frame.messages.at(-1).paused && frame.messages.at(-1).muted);
  h.shim(frame, { wantsAudio: true, wantsMedia: true });
  await h.time.advance(3000);
  assert.equal(h.requests("audio_spectrum").length, 0);
  assert.equal(h.requests("now_playing").length, 0);
});

test("an HTML page only polls requested streams while playing and receives unchanged covers once", async () => {
  const h = player({ invoke(name, args) {
    if (name === "now_playing") return { track: "song", playing: true, cover: args.have ? null : "data:cover" };
    if (name === "audio_spectrum") return [0, 1];
  } });
  const p = params("web");
  h.show(p);
  const [frame] = h.nodes;
  h.shim(frame, { ready: true });
  frame.emit("load");
  h.time.frame();
  await h.time.advance(10000);
  assert.equal(h.time.counts.timers, 0);
  h.shim(frame, { wantsAudio: true, wantsMedia: true });
  h.shim(frame, { wantsAudio: true });
  await h.time.advance(6000);
  assert.equal(h.requests("audio_spectrum").length, 181);
  assert.deepEqual(h.requests("now_playing").map((a) => a.have), [null, "song", "song"]);
  assert.equal(frame.messages.filter((m) => m.type === "media").length, 1);
  assert.equal(frame.messages.filter((m) => m.type === "audio").length, 181);
  h.show({ ...p, paused: true });
  assert.equal(h.time.timers.size, 0);
  h.show(p);
  await h.time.advance(33);
  assert.equal(h.requests("audio_spectrum").length, 182);
  h.shim(frame, { ready: true, wantsAudio: false, wantsMedia: false });
  await h.time.advance(5000);
  assert.equal(h.requests("audio_spectrum").length, 182);
  assert.equal(h.requests("now_playing").length, 3);
});

test("paused HTML holds animation callbacks, preserves cancellation and resumes without duplicated loops", async () => {
  const { ctx, time, send, messages } = webPage();
  const frames = [];
  const render = (t) => { frames.push(t); ctx.requestAnimationFrame(render); };
  ctx.requestAnimationFrame(render);
  time.frame();
  const stale = ctx.requestAnimationFrame(() => assert.fail("cancelled before resume"));
  send({ paused: true }, {}); // Not the parent.
  assert.equal(time.frames.size, 3);
  send({ paused: true });
  ctx.cancelAnimationFrame(stale);
  const held = ctx.requestAnimationFrame(() => assert.fail("cancelled while paused"));
  ctx.cancelAnimationFrame(held);
  const extra = [];
  ctx.requestAnimationFrame((t) => extra.push(t));
  assert.equal(time.frames.size, 0);
  assert.equal(time.timers.size, 0);
  for (let i = 0; i < 3600; i++) time.frame();
  await time.advance(60000);
  assert.deepEqual(frames, [0]);
  assert.equal(messages.filter((m) => m.stats).length, 0);
  send({ paused: false });
  send({ paused: false });
  time.frame();
  assert.deepEqual(frames, [0, 60000]);
  assert.deepEqual(extra, [60000]);
  assert.equal(time.frames.size, 2);
  for (let i = 1; i < 600; i++) time.frame();
  await time.advance(10000);
  assert.equal(messages.at(-1).stats.fps, 60);
});

test("a listener installed while paused can restart its own loop exactly once", () => {
  const { ctx, time, send } = webPage();
  let draws = 0, once = 0;
  function render() { draws++; ctx.requestAnimationFrame(render); }
  send({ paused: true });
  ctx.wallpaperPropertyListener = { setPaused(value) { if (!value) ctx.requestAnimationFrame(render); } };
  ctx.requestAnimationFrame(render);
  ctx.requestAnimationFrame(() => once++);
  send({ paused: false });
  for (let i = 0; i < 61; i++) time.frame();
  assert.equal(draws, 61);
  assert.equal(once, 1);
  assert.equal(time.frames.size, 2);
});

test("a paused listener can drain a loop that creates new bound callbacks", () => {
  for (const before of [false, true]) {
    const { ctx, time, send } = webPage();
    let paused = false, draws = 0;
    const request = () => ctx.requestAnimationFrame(render.bind(null));
    function render() {
      if (paused) return;
      draws++;
      request();
    }
    send({ paused: true });
    if (before) request();
    ctx.wallpaperPropertyListener = { setPaused(value) { paused = value; if (!paused) request(); } };
    if (!before) request();
    for (let i = 0; i < 5; i++) time.frame();
    assert.equal(time.frames.size, 0);
    send({ paused: false });
    for (let i = 0; i < 60; i++) time.frame();
    assert.equal(draws, 60);
  }
});

test("a page that ends and restarts its own loop never picks up a second loop", () => {
  const { ctx, time, send } = webPage();
  let paused = false, draws = 0;
  function tick() {
    if (paused) return;
    draws++;
    ctx.requestAnimationFrame(tick);
  }
  ctx.wallpaperPropertyListener = {
    setPaused(value) {
      paused = value;
      if (!paused) ctx.requestAnimationFrame(tick);
    },
  };
  ctx.requestAnimationFrame(tick);
  for (let i = 1; i <= 10; i++) {
    time.frame();
    assert.equal(draws, i);
    send({ paused: true });
    time.frame();
    assert.equal(time.frames.size, 0);
    send({ paused: false });
    assert.equal(time.frames.size, 2, "one page loop and one cost counter");
  }
});

test("a timer requesting frames throughout a pause cannot build an unbounded resume queue", () => {
  const { ctx, time, send } = webPage();
  let resumed = false;
  ctx.requestAnimationFrame(() => { resumed = true; });
  send({ paused: true });
  for (let i = 0; i < 10000; i++) ctx.requestAnimationFrame(() => {});
  assert.equal(time.frames.size, 0);
  send({ paused: false });
  assert.ok(time.frames.size <= 257);
  time.frame();
  assert.equal(resumed, true);
});

test("HTML pause applies to detached media, autoplay and new play requests without starting idle elements", async () => {
  const { ctx, Media, send, document } = webPage();
  const playing = new Media(), detached = new Media(false), idle = new Media(), removed = new Media();
  const audio = new ctx.AudioContext();
  assert.ok(audio.suspended);
  send({ paused: false, muted: false, volume: 0.25 });
  await Promise.all([playing.play(), detached.play(), removed.play()]);
  assert.equal(audio.suspended, false);
  assert.equal(detached.volume, 0.25);
  send({ paused: true });
  assert.ok(audio.suspended && playing.paused && detached.paused);
  removed.isConnected = false;
  const added = new Media(), cancelled = new Media(), autoplay = new Media();
  const waiting = added.play();
  const aborted = cancelled.play();
  cancelled.pause();
  await assert.rejects(aborted, { name: "AbortError" });
  autoplay.paused = false;
  document.emit("play", { target: autoplay });
  assert.ok(autoplay.paused && autoplay.muted);
  assert.equal(added.plays, 0);
  send({ paused: false, volume: 0.75 });
  await waiting;
  assert.equal(playing.plays, 2);
  assert.equal(detached.plays, 2);
  assert.equal(detached.volume, 0.75);
  assert.equal(idle.plays, 0);
  assert.equal(added.plays, 1);
  assert.equal(cancelled.plays, 0);
  assert.equal(autoplay.plays, 1);
  assert.equal(removed.plays, 1);
  send({ muted: true });
  assert.ok(audio.suspended && detached.muted);
});

test("a paused page bounds detached play requests while preserving active audio", async () => {
  const { Media, send } = webPage();
  const active = new Media(false);
  await active.play();
  send({ paused: true });
  const sounds = Array.from({ length: 3600 }, () => new Media(false));
  const promises = Promise.allSettled(sounds.map((sound) => sound.play()));
  send({ paused: false });
  const results = await promises;
  const resumed = sounds.filter((s) => s.plays > 0).length;
  assert.equal(active.plays, 2);
  assert.ok(resumed > 0 && resumed < 32);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, resumed);
  assert.equal(results.at(-1).reason.name, "AbortError");
});

test("late album art and audio samples cannot overwrite newer or paused page state", () => {
  const { ctx, send, images } = webPage();
  const audio = [], thumbnails = [];
  ctx.wallpaperRegisterAudioListener((levels) => audio.push(levels));
  ctx.wallpaperRegisterMediaThumbnailListener((m) => thumbnails.push(m.thumbnail));
  send({ type: "media", data: { track: "a", cover: "old" } });
  send({ type: "media", data: { track: "b", cover: "new" } });
  images[1].onload();
  images[0].onload();
  assert.deepEqual(thumbnails, ["new"]);
  send({ type: "audio", data: [1] });
  send({ paused: true });
  send({ type: "audio", data: [2] });
  assert.deepEqual(audio, [[1]]);
});
