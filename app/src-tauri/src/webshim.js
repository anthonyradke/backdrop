// Injected at the top of every HTML wallpaper's pages by the loopback server (loopback.rs). The
// player posts { backdrop: {...} } to the page; this turns that into Wallpaper Engine's web API,
// which Workshop pages are written against, and applies Backdrop's mute and pause settings:
//
// - window.wallpaperPropertyListener: applyUserProperties (the wallpaper's own settings, all of them
//   once and then what changes), applyGeneralProperties ({ fps }), setPaused
// - window.wallpaperRegisterAudioListener: 128 levels (64 left, 64 right) about 30 times a second
// - window.wallpaperRegisterMedia*Listener: what the computer is playing
(function () {
  "use strict";
  if (window.__backdrop) return;
  const state = { paused: false, muted: true, volume: 0.5 };
  const tell = (msg) => { try { window.parent.postMessage({ backdropShim: msg }, "*"); } catch {} };

  // ---------- sound and pausing ----------

  // Hold pending animation callbacks across a pause, including those requested while
  // paused. Each one keeps its cancellation handle and gets a native timestamp on resume.
  const request = window.requestAnimationFrame.bind(window);
  const cancel = window.cancelAnimationFrame.bind(window);
  const pending = new Map();
  // Some pages request frames from a timer even while paused. Keep the existing loops,
  // but don't build up hours of extra callbacks to run on the first frame back.
  const MAX_PAUSED_FRAMES = 256;
  let serial = 0;
  let resuming, drainPausedFrame = false;
  window.requestAnimationFrame = (callback) => {
    if (typeof callback !== "function") return request(callback);
    // A page initialized while paused may have queued the same loop it now restarts
    // from setPaused(false). Reuse that pending frame only during the resume handler.
    const heldId = resuming?.get(callback);
    if (heldId && pending.has(heldId)) {
      resuming.delete(callback);
      return heldId;
    }
    const id = ++serial;
    if (state.paused && pending.size >= MAX_PAUSED_FRAMES) return id;
    const job = { callback, run(time) {
      if (!pending.delete(id)) return;
      if (state.paused) drainPausedFrame = false;
      callback.call(window, time);
    } };
    pending.set(id, job);
    if (!state.paused || drainPausedFrame) job.handle = request(job.run);
    return id;
  };
  window.cancelAnimationFrame = (id) => {
    const job = pending.get(+id);
    if (!job) return;
    pending.delete(+id);
    if (job.handle != null) cancel(job.handle);
  };
  function pauseFrames(paused) {
    // A page with its own pause listener may rely on its last tick to end its loop,
    // then start a fresh one on resume. Let that tick run once.
    drainPausedFrame = paused && typeof listener?.setPaused === "function";
    for (const job of pending.values()) {
      if (paused && !drainPausedFrame) { cancel(job.handle); job.handle = null; }
      else if (job.handle == null) job.handle = request(job.run);
    }
  }

  // A page can also play a detached new Audio(). Keep track only while it's playing,
  // and resume only media that was active or explicitly asked to start during a pause.
  const playing = new Set(), held = new Map();
  // A timer can create a new detached Audio object on every tick. Previously
  // playing elements keep their places even if there are more than this limit.
  const MAX_PAUSED_MEDIA = 32;
  const play = HTMLMediaElement.prototype.play;
  const pause = HTMLMediaElement.prototype.pause;
  function applySound(m) {
    m.muted = state.muted || state.paused;
    if (!state.muted) m.volume = state.volume;
  }
  function forget() { if (this.paused || this.ended || this.error) playing.delete(this); }
  function hold(m, active = false) {
    if (!held.has(m) && (active || held.size < MAX_PAUSED_MEDIA)) held.set(m, { connected: m.isConnected });
    if (!m.paused) pause.call(m);
    playing.delete(m);
    return held.get(m);
  }
  HTMLMediaElement.prototype.play = function () {
    applySound(this);
    if (state.paused) {
      const wait = hold(this);
      if (!wait) return Promise.reject(new DOMException("Too many paused media requests", "AbortError"));
      return wait.promise ??= new Promise((resolve, reject) => { wait.resolve = resolve; wait.reject = reject; });
    }
    const result = play.call(this);
    if (!this.paused && !playing.has(this)) {
      playing.add(this);
      for (const type of ["pause", "ended", "emptied", "error"]) this.addEventListener(type, forget);
    }
    return result;
  };
  HTMLMediaElement.prototype.pause = function () {
    held.get(this)?.reject?.(new DOMException("Playback cancelled", "AbortError"));
    held.delete(this);
    return pause.call(this);
  };
  // Autoplay doesn't go through the play() method.
  document.addEventListener("play", (e) => {
    if (!(e.target instanceof HTMLMediaElement)) return;
    applySound(e.target);
    if (state.paused) hold(e.target);
  }, true);
  const contexts = new Set();
  const AC = window.AudioContext;
  if (AC) {
    window.AudioContext = function (...args) {
      const ctx = new AC(...args);
      contexts.add(ctx);
      ctx.addEventListener("statechange", () => { if (ctx.state === "closed") contexts.delete(ctx); });
      if (state.muted || state.paused) ctx.suspend().catch(() => {});
      return ctx;
    };
    window.AudioContext.prototype = AC.prototype;
  }

  function onState(s) {
    const was = { ...state };
    Object.assign(state, s);
    if (state.paused !== was.paused || state.muted !== was.muted || state.volume !== was.volume) {
      for (const m of new Set([...document.querySelectorAll("audio, video"), ...playing])) {
        applySound(m);
        if (state.paused && !m.paused) hold(m, !was.paused);
      }
    }
    if ((state.muted || state.paused) !== (was.muted || was.paused)) {
      for (const ctx of contexts) {
        if (state.muted || state.paused) ctx.suspend().catch(() => {});
        else ctx.resume().catch(() => {});
      }
    }
    if (state.paused !== was.paused) {
      pauseFrames(state.paused);
      measure(!state.paused);
      if (!state.paused) {
        for (const [m, wait] of held) {
          if (wait.connected && !m.isConnected) wait.reject?.(new DOMException("Media removed", "AbortError"));
          else if (wait.resolve) wait.resolve(m.play());
          else m.play().catch(() => {});
        }
        held.clear();
      }
      if (!state.paused && typeof listener?.setPaused === "function") {
        resuming = new Map();
        for (const [id, job] of pending) resuming.set(job.callback, id);
      }
      call("setPaused", state.paused);
      resuming = null;
    }
  }

  // ---------- wallpaperPropertyListener ----------

  // The page may set the listener before or after the properties arrive, so they're kept and
  // handed over whenever it's (re)assigned, the way Wallpaper Engine calls it on load.
  let listener = null;
  let props = null;
  const call = (fn, arg) => { try { listener?.[fn]?.(arg); } catch (e) { console.error(e); } };
  Object.defineProperty(window, "wallpaperPropertyListener", {
    configurable: true,
    get: () => listener,
    set: (v) => {
      listener = v;
      if (props) call("applyUserProperties", props);
      call("applyGeneralProperties", { fps: 30 });
      if (state.paused) {
        // A loop started during a pause may use a new bound callback on every
        // request. Give it the same final paused tick as a loop already running.
        pauseFrames(true);
        call("setPaused", true);
      }
    },
  });
  function onProps(next) {
    if (!next || typeof next !== "object") return;
    const changed = {};
    for (const [k, v] of Object.entries(next)) {
      if (!props || JSON.stringify(props[k]) !== JSON.stringify(v)) changed[k] = v;
    }
    props = next;
    if (Object.keys(changed).length) call("applyUserProperties", changed);
  }

  // ---------- audio ----------

  const audioListeners = [];
  window.wallpaperRegisterAudioListener = (cb) => {
    if (typeof cb !== "function") return;
    audioListeners.push(cb);
    if (audioListeners.length === 1) tell({ wantsAudio: true });
  };
  function onAudio(levels) {
    if (!Array.isArray(levels) || state.paused) return;
    for (const cb of audioListeners) { try { cb(levels); } catch (e) { console.error(e); } }
  }

  // ---------- media ----------

  const mediaListeners = { properties: [], thumbnail: [], playback: [], status: [], timeline: [] };
  let wantsMedia = false;
  const register = (kind) => (cb) => {
    if (typeof cb !== "function") return;
    mediaListeners[kind].push(cb);
    if (!wantsMedia) { wantsMedia = true; tell({ wantsMedia }); }
  };
  window.wallpaperRegisterMediaPropertiesListener = register("properties");
  window.wallpaperRegisterMediaThumbnailListener = register("thumbnail");
  window.wallpaperRegisterMediaPlaybackListener = register("playback");
  window.wallpaperRegisterMediaStatusListener = register("status");
  window.wallpaperRegisterMediaTimelineListener = register("timeline");
  const emit = (kind, event) => { for (const cb of mediaListeners[kind]) { try { cb(event); } catch (e) { console.error(e); } } };
  let now = null;
  function onMedia(next) {
    const was = now;
    now = next && typeof next === "object" ? next : null;
    if (!!now !== !!was) emit("status", { enabled: !!now });
    if (!now) { if (was) emit("playback", { state: 0 }); return; }
    if (now.title !== was?.title || now.artist !== was?.artist) {
      emit("properties", { title: now.title, artist: now.artist, albumTitle: now.album, albumArtist: now.artist, subTitle: "", genres: "", contentType: "music" });
    }
    if (now.playing !== was?.playing) emit("playback", { state: now.playing ? 1 : 2 });
    if (now.cover && now.cover !== was?.cover) thumbnail(now.cover);
  }
  function thumbnail(src) {
    const img = new Image();
    img.onload = () => {
      if (now?.cover !== src) return;
      let color = [0, 0, 0];
      try {
        const c = document.createElement("canvas");
        c.width = c.height = 1;
        const g = c.getContext("2d");
        g.drawImage(img, 0, 0, 1, 1);
        color = [...g.getImageData(0, 0, 1, 1).data].slice(0, 3).map((v) => v / 255);
      } catch {}
      const light = color[0] * 0.3 + color[1] * 0.59 + color[2] * 0.11 > 0.5;
      const hex = "#" + color.map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("");
      const text = light ? "#000000" : "#ffffff";
      emit("thumbnail", { thumbnail: src, primaryColor: hex, secondaryColor: hex, tertiaryColor: hex, textColor: text, highContrastColor: text });
    };
    img.src = src;
  }

  // ---------- cost ----------

  // Frames the page draws and time it spends in long tasks, sent every 10 s while it plays, so the
  // library can say how heavy the wallpaper is.
  let frames, busy, since, counter, timer, observer;
  const count = () => { frames++; counter = request(count); };
  try {
    observer = new PerformanceObserver((list) => { for (const e of list.getEntries()) busy += e.duration; });
  } catch {}
  function measure(active) {
    if (!active) {
      cancel(counter);
      clearInterval(timer);
      observer?.disconnect();
      return;
    }
    frames = busy = 0;
    since = performance.now();
    counter = request(count);
    try { observer?.observe({ type: "longtask", buffered: false }); } catch {}
    timer = setInterval(() => {
      const end = performance.now(), secs = (end - since) / 1000;
      if (secs > 0) tell({ stats: { fps: frames / secs, busy: busy / secs } });
      frames = busy = 0;
      since = end;
    }, 10000);
  }
  measure(true);

  // ---------- messages ----------

  const handlers = { state: onState, props: onProps, audio: onAudio, media: onMedia };
  window.__backdrop = { state };
  window.addEventListener("message", (e) => {
    if (e.source !== window.parent || !e.data || typeof e.data !== "object" || !e.data.backdrop) return;
    const msg = e.data.backdrop;
    // Without a type it's the state, as Backdrop has always sent it.
    const handler = handlers[msg.type || "state"];
    if (handler) handler(msg.type ? msg.data : msg);
  });
  const ready = () => tell({ ready: true, wantsAudio: audioListeners.length > 0, wantsMedia });
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", ready, { once: true });
  else ready();
})();
