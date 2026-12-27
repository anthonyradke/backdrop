"use strict";
// Drive the real player and injected page script without a WebView, media decoder or desktop.
const { load } = require("./load.js");

const flush = () => new Promise((resolve) => setImmediate(resolve));

function clock() {
  const timers = new Map(), frames = new Map();
  const counts = { timers: 0, frames: 0 };
  let now = 0, id = 0;
  const schedule = (fn, ms, period = 0) => {
    timers.set(++id, { fn, at: now + ms, period });
    return id;
  };
  const env = {
    performance: { now: () => now },
    setTimeout: schedule, clearTimeout: (id) => timers.delete(id),
    setInterval: (fn, ms) => schedule(fn, ms, ms), clearInterval: (id) => timers.delete(id),
    requestAnimationFrame: (fn) => { frames.set(++id, fn); return id; },
    cancelAnimationFrame: (id) => frames.delete(id),
  };
  async function advance(ms) {
    const end = now + ms;
    for (;;) {
      let key, next;
      for (const [k, t] of timers) if (t.at <= end && (!next || t.at < next.at)) { key = k; next = t; }
      if (!next) break;
      now = next.at;
      if (next.period) next.at += next.period;
      else timers.delete(key);
      counts.timers++;
      next.fn();
      await flush();
    }
    now = end;
    await flush();
  }
  function frame() {
    for (const [k, fn] of [...frames]) {
      if (!frames.delete(k)) continue;
      counts.frames++;
      fn(now);
    }
  }
  return { env, timers, frames, counts, advance, frame };
}

class Events {
  listeners = new Map();
  addEventListener(type, fn, opts) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Map());
    this.listeners.get(type).set(fn, opts?.once);
  }
  emit(type, data) {
    const e = { target: this, preventDefault() {}, ...data };
    for (const [fn, once] of this.listeners.get(type) || []) {
      if (once) this.listeners.get(type).delete(fn);
      fn.call(this, e);
    }
    this["on" + type]?.(e);
  }
}

function params(kind, extra = {}) {
  return {
    kind, src: kind + "/wallpaper", fit: "cover", paused: false, volume: 0.5, muted: true,
    speed: 1, rect: [0, 0, 1920, 1080], shade: [], capture: null, ...extra,
  };
}

function player(options = {}) {
  const time = clock(), events = new Events(), document = new Events();
  const nodes = [], created = [], calls = [];
  const shades = { writes: 0, replaceChildren() { this.writes++; } };
  class Element extends Events {
    constructor(tag) {
      super();
      this.tagName = tag.toUpperCase();
      this.dataset = {};
      this.style = {};
      this.attrs = {};
      this.classList = new Set();
      this.paused = true;
      this.plays = this.releases = 0;
      this.messages = [];
      if (tag === "iframe") this.contentWindow = { postMessage: (m) => this.messages.push(m.backdrop) };
      if (tag === "video") {
        this.videoWidth = 1920; this.videoHeight = 1080;
        this.quality = { totalVideoFrames: 0, droppedVideoFrames: 0 };
        this.getVideoPlaybackQuality = () => ({ ...this.quality });
      }
      created.push(this);
    }
    setAttribute(k, v) { this.attrs[k] = v; }
    removeAttribute(k) { delete this[k]; }
    remove() { if (nodes.includes(this)) nodes.splice(nodes.indexOf(this), 1); }
    pause() { this.paused = true; }
    play() { this.plays++; this.paused = false; return options.play?.(this) ?? Promise.resolve(); }
    load() { this.releases++; }
    decode() { return Promise.resolve(); }
    getContext() { return { drawImage: options.draw || (() => {}) }; }
    toBlob(callback, type, quality) {
      if (options.encode) options.encode(callback, this, type, quality);
      else callback({ type });
    }
  }
  Object.assign(document, {
    createElement: (tag) => new Element(tag), getElementById: () => shades,
    body: { appendChild: (node) => nodes.push(node) }, querySelectorAll: () => nodes.slice(),
  });
  class Scene {
    constructor(canvas, opts) {
      this.canvas = canvas;
      this.opts = opts;
      this.programs = new Map();
      this.layers = [];
      this.warnings = [];
      this.paused = this.running = false;
      this.draws = this.captures = this.destroys = 0;
      this.time = 0;
      this.pointers = []; this.levels = []; this.tracks = [];
    }
    async load() { await options.loadScene?.(this); }
    start() { this.running = true; }
    renderAt() { this.draws++; }
    frameDataUrl() { this.captures++; return options.capture?.(this) ?? "data:image/jpeg;base64,scene"; }
    destroy() { this.running = false; this.destroyed = true; this.destroys++; }
    setFit(fit) { this.fit = fit; }
    setAudio(mute, volume) { this.audio = [mute, volume]; }
    setPaused(p) { this.paused = p; }
    setPointer(...p) { this.pointers.push(p); }
    setSpectrum(data) { this.levels.push(data); }
    setMedia(data) { this.tracks.push(data); }
  }
  let listener;
  const me = { listen: async (_name, fn) => { listener = fn; } };
  const invoke = async (name, args) => {
    calls.push({ name, args });
    return options.invoke?.(name, args) ?? null;
  };
  const ctx = load(["player.js"], {
    ...time.env, document, AbortController, innerWidth: 1920, innerHeight: 1080,
    addEventListener: events.addEventListener.bind(events),
    FileReader: class {
      readAsDataURL(blob) { this.result = "data:" + blob.type + ";base64,frame"; this.onload(); }
    },
    fetch: options.fetch || (async () => ({ json: async () => ({}) })),
    WE: { Scene }, Image: class extends Element { constructor() { super("img"); } },
    __TAURI__: { core: { invoke, convertFileSrc: () => "http://media.localhost/" }, webviewWindow: { getCurrentWebviewWindow: () => me } },
  });
  return {
    time, events, calls, nodes, created, shades, ctx,
    show: (payload) => listener({ payload }),
    shim: (frame, data) => events.emit("message", { source: frame.contentWindow, data: { backdropShim: data } }),
    requests: (name) => calls.filter((c) => c.name === name).map((c) => c.args),
  };
}

function webPage() {
  const time = clock(), events = new Events(), document = new Events();
  const messages = [], elements = [], images = [];
  const parent = { postMessage: (m) => messages.push(m.backdropShim) };
  class Media extends Events {
    paused = true;
    plays = 0;
    dataset = {};
    constructor(connected = true) {
      super();
      this.isConnected = connected;
      if (connected) elements.push(this);
    }
    play() { this.paused = false; this.plays++; return Promise.resolve(); }
    pause() { this.paused = true; this.emit("pause"); }
  }
  class AudioContext extends Events {
    suspended = false;
    async suspend() { this.suspended = true; }
    async resume() { this.suspended = false; }
  }
  Object.assign(document, {
    readyState: "complete", querySelectorAll: () => elements.filter((m) => m.isConnected),
    createElement: () => ({ getContext: () => null }),
  });
  const ctx = load(["../src-tauri/src/webshim.js"], {
    ...time.env, parent, document, HTMLMediaElement: Media, AudioContext, DOMException,
    Image: class { constructor() { images.push(this); } },
    addEventListener: events.addEventListener.bind(events),
  });
  const send = (backdrop, source = parent) => events.emit("message", { source, data: { backdrop } });
  return { time, ctx, send, messages, Media, document, images };
}

module.exports = { flush, player, params, webPage };
