// One of these runs per display, or one for all of them when a wallpaper is spanned. It shows
// whatever the engine says (player_init on load, then player:update events) and crossfades when
// the wallpaper changes.
const { invoke, convertFileSrc } = window.__TAURI__.core;
const me = window.__TAURI__.webviewWindow.getCurrentWebviewWindow();

const BASE = convertFileSrc("", "media"); // http://media.localhost/ on Windows
const FIT = { cover: "cover", contain: "contain", stretch: "fill", center: "none" };
let cur = null;
const report = (msg) => invoke("player_log", { msg: String(msg) }).catch(() => {});
window.addEventListener("error", (e) => report(`script error: ${e.message}`));
window.addEventListener("unhandledrejection", (e) => report(`unhandled: ${e.reason}`));
let el = null;
let visible = null; // The last layer that made it to the screen, even while its successor loads.

function url(src, base = BASE) {
  return base + src.split("/").map(encodeURIComponent).join("/");
}

// Keep the outgoing picture for the crossfade, but stop its playback right away. A layer
// superseded before it became visible can release its decoder or WebGL context immediately.
function swap(p) {
  if (el) {
    clearTimeout(el.rebuild);
    cancelAnimationFrame(el.revealFrame);
    el.requests.abort();
    if (el !== visible) dispose(el);
    else if (el.scene) el.scene.setPaused(true);
    else if (el.tagName === "VIDEO") el.pause();
    else if (el.tagName === "IFRAME") post(el, { paused: true, muted: true, volume: 0, speed: 1 });
  }
  let next;
  if (p.kind === "video") {
    next = document.createElement("video");
    next.loop = true;
    next.muted = true;
    next.playsInline = true;
    next.preload = "auto";
    next.disablePictureInPicture = true;
    next.addEventListener("loadeddata", () => reveal(next));
    next.addEventListener("loadedmetadata", () => { if (cur && el === next) applyFit(cur); });
    next.addEventListener("error", () => {
      if (next !== el) return;
      const why = next.error?.message || next.error?.code;
      if (!next.dataset.base && p.fallback) {
        // Some WebViews can't stream video from a custom protocol; the loopback server always works.
        report(`media:// couldn't play ${p.src} (${why}); switching to loopback`);
        next.dataset.base = p.fallback;
        next.src = url(p.src, p.fallback);
        playVideo(next, cur);
        return;
      }
      report(`can't play ${p.src}: ${why}`);
      // Black rather than the previous wallpaper, which would look like the change didn't happen.
      reveal(next);
    });
    next.src = url(p.src);
  } else if (p.kind === "scene") {
    next = document.createElement("canvas");
    const canvas = next;
    const scene = canvas.scene = new WE.Scene(canvas, {
      base: url(p.src), stock: `${BASE}we-assets/`, screen: [p.rect[2], p.rect[3]], properties: p.properties,
      log: (msg) => { if (el === canvas) report(msg); },
    });
    // A GPU reset or driver update takes the WebGL context away. The scene is rebuilt on a new
    // canvas once the GPU is back, or after a few seconds if the browser never says so.
    canvas.addEventListener("webglcontextlost", (e) => {
      if (scene.destroyed || el !== canvas || canvas.rebuild) return;
      e.preventDefault();
      report(`scene ${p.src}: lost the WebGL context; rebuilding`);
      scene.setPaused(true);
      const again = () => { if (el === canvas) show(cur, true); };
      canvas.rebuild = setTimeout(again, 5000);
      canvas.addEventListener("webglcontextrestored", again, { once: true });
      capture(cur);
      updateActivity();
    });
  } else if (p.kind === "web") {
    next = document.createElement("iframe");
    next.setAttribute("allow", "autoplay; fullscreen");
    // Pages from media:// count as the app itself and could call its commands, so a wallpaper runs
    // on the loopback server's origin (see loopback.rs). Without it, it gets an opaque origin.
    next.setAttribute("sandbox", p.web ? "allow-scripts allow-same-origin allow-forms allow-pointer-lock" : "allow-scripts");
    const frame = next;
    next.addEventListener("load", () => {
      if (el !== frame) return;
      if (!frame.ready) webReady(frame);
      reveal(frame);
    });
    next.src = url(p.src, p.web || BASE);
  } else {
    next = document.createElement("img");
    next.src = url(p.src);
    next.decode().then(() => { if (el === next) applyFit(cur); reveal(next); }, () => reveal(next));
  }
  next.requests = new AbortController();
  next.className = "layer";
  document.body.appendChild(next);
  el = next;
  if (next.scene) loadScene(next, p);
}

// Scripts can read the cursor or create new layers. With fixed layers, check the compiled
// uniforms and particle controls once, after load has settled all shader promises.
async function needsPointer(scene) {
  if (scene.parallaxOn || scene.scripts?.length || !scene.programs) return true;
  for (const layer of scene.layers) {
    for (const part of layer.parts || []) {
      for (const control of part.sys.controls.values()) if (control.follow) return true;
    }
  }
  const shaders = await Promise.allSettled(scene.programs.values());
  return shaders.some(({ value }) => value?.uniforms && ("g_PointerPosition" in value.uniforms || "g_PointerPositionLast" in value.uniforms));
}

async function loadScene(canvas, p) {
  const scene = canvas.scene;
  try {
    await scene.load();
    if (el === canvas) canvas.wantsPointer = await needsPointer(scene);
    // A load already in progress may have finished creating resources after disposal.
    if (el !== canvas) return scene.destroy();
    if (canvas.rebuild) return;
    applyFit(cur);
    applyScene(scene, cur);
    scene.start();
    if (scene.paused) scene.renderAt(scene.time, true);
    reveal(canvas);
    updateActivity();
  } catch (e) {
    if (el === canvas && canvas.rebuild) return;
    scene.destroy();
    if (el !== canvas) return;
    report(`scene ${p.src} failed: ${e.message || e}`);
    showPreview(p, canvas);
  }
}

function reveal(node) {
  if (node !== el || node === visible || node.revealFrame) return;
  node.revealFrame = requestAnimationFrame(() => {
    if (node !== el) return;
    const previous = visible;
    visible = node;
    node.classList.add("on");
    if (previous) setTimeout(() => dispose(previous), 700);
    capture(cur);
  });
}

// A scene that can't run still has a picture of itself, which takes the canvas's place.
async function showPreview(p, canvas) {
  const project = await fetch(url(`${p.src}project.json`), { signal: canvas.requests.signal }).then((r) => r.json()).catch(() => null);
  if (el !== canvas) return;
  if (!project?.preview) return reveal(canvas);
  const img = document.createElement("img");
  img.requests = canvas.requests;
  img.className = "layer";
  img.style.objectFit = "cover";
  img.src = url(p.src + project.preview);
  document.body.appendChild(img);
  el = img;
  canvas.remove();
  img.decode().then(() => reveal(img), () => reveal(img));
}

function dispose(node) {
  node.scene?.destroy();
  if (node.tagName === "VIDEO") {
    node.pause();
    node.removeAttribute("src");
    node.load(); // releases the decoder
  } else if (node.tagName === "IMG") node.removeAttribute("src");
  node.remove();
}

// "Fit height" is Fill for media wider than the screen and Fit for narrower media.
function applyFit(p) {
  if (el.tagName !== "VIDEO" && el.tagName !== "IMG" && el.tagName !== "CANVAS") return;
  let fit = FIT[p.fit] || "cover";
  if (p.fit === "height") {
    const w = el.videoWidth || el.naturalWidth || el.width, h = el.videoHeight || el.naturalHeight || el.height;
    fit = w && h && w / h < innerWidth / innerHeight ? "contain" : "cover";
  }
  el.style.objectFit = fit;
  if (el.scene && !el.rebuild && !el.scene.destroyed) el.scene.setFit(fit, innerWidth, innerHeight);
}
addEventListener("resize", () => { if (cur && (el?.scene || cur.fit === "height")) applyFit(cur); });

// A full-size frame of the wallpaper becomes the system wallpaper underneath, so the desktop
// matches before the player starts. A separate element does the grab so the visible one is never
// switched to CORS mode.
let pendingCapture;
function capture(p) {
  const node = el, id = p.capture;
  if (pendingCapture && (pendingCapture.node !== node || pendingCapture.id !== id || node.rebuild)) {
    clearTimeout(pendingCapture.timer);
    pendingCapture.controller.abort();
    pendingCapture = null;
  }
  // Start the settling delay when there's a picture. Loading a scene can take longer than
  // the delay, and there's no guarantee another update will come along to retry it.
  if (!id || pendingCapture || node !== visible || node.rebuild || p.kind === "web") return;
  if (p.kind === "scene" && !node.scene?.running) return;
  const job = pendingCapture = { node, id, controller: new AbortController() };
  const { signal } = job.controller;
  const delay = p.kind === "scene" ? 4000 : 2500;
  let attempts = 0;
  const save = async () => {
    try {
      let data;
      if (node.scene) data = node.scene.frameDataUrl();
      else {
        const base = node.dataset.base || BASE;
        try { data = await grab(url(p.src, base), p.kind, signal); }
        catch (e) {
          if (signal.aborted || !p.fallback || base === p.fallback) throw e;
          data = await grab(url(p.src, p.fallback), p.kind, signal);
        }
      }
      if (!signal.aborted) await invoke("save_frame", { id, data });
    } catch (e) {
      if (signal.aborted) return;
      report(`no still frame for ${p.src}: ${e}`);
      if (++attempts < 3) job.timer = setTimeout(save, delay);
    }
  };
  job.timer = setTimeout(save, delay);
}

function grab(src, kind, signal) {
  return new Promise((resolve, reject) => {
    const video = kind === "video", g = document.createElement(video ? "video" : "img");
    const timer = setTimeout(() => fail("timeout"), 20000);
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      g.onloadedmetadata = g.onseeked = g.onloadeddata = g.onload = g.onerror = null;
      g.removeAttribute("src");
      if (video) g.load();
    };
    const fail = (e) => { done(); reject(e); };
    const abort = () => fail("cancelled");
    signal.addEventListener("abort", abort);
    const draw = (w, h) => {
      try {
        if (!w || !h) throw new Error("empty frame");
        // Big enough for a 4K screen, small enough to stay a few MB.
        const k = Math.min(1, 3840 / Math.max(w, h));
        const c = document.createElement("canvas");
        c.width = Math.max(1, Math.round(w * k));
        c.height = Math.max(1, Math.round(h * k));
        c.getContext("2d").drawImage(g, 0, 0, c.width, c.height);
        resolve(jpeg(c, signal));
      } catch (e) { reject(e); }
      finally { done(); }
    };
    g.crossOrigin = "anonymous";
    g.onerror = () => fail("can't decode");
    if (video) {
      g.muted = true;
      g.preload = "auto";
      g.onloadedmetadata = () => {
        try { g.currentTime = Math.min(1, (g.duration || 2) / 2); }
        catch {} // A stream that can't seek can still supply its first decoded frame.
      };
      g.onseeked = () => draw(g.videoWidth, g.videoHeight);
      g.onloadeddata = () => { if (!g.seeking) draw(g.videoWidth, g.videoHeight); };
    } else g.onload = () => draw(g.naturalWidth, g.naturalHeight);
    g.src = src;
  });
}

// Let the browser encode away from the playback loop. The decoder can be released as
// soon as its frame has been drawn, before the JPEG or its data URL is ready.
async function jpeg(canvas, signal) {
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.9));
  if (signal.aborted || !blob) throw new Error("no JPEG");
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

const sameProps = (a, b) => a?.properties === b?.properties || JSON.stringify(a?.properties ?? {}) === JSON.stringify(b?.properties ?? {});

function show(p, rebuild = false) {
  if (!p) return;
  const old = cur;
  cur = p;
  // Scenes read properties while loading. An HTML page gets them live.
  const changed = rebuild || !old || old.src !== p.src || old.kind !== p.kind || (p.kind === "scene" && !sameProps(old, p));
  if (changed) swap(p);
  if (!old || JSON.stringify(old.shade) !== JSON.stringify(p.shade)) {
    document.getElementById("shades").replaceChildren(...p.shade.map((s) => {
      const strip = document.createElement("div");
      strip.className = "shade";
      strip.style.cssText = `left:${s.left}%;width:${s.width}%;bottom:${s.bottom}%`;
      return strip;
    }));
  }
  if ((changed || old.fit !== p.fit) && (!el.scene || el.scene.running)) applyFit(p);
  if (el.tagName === "VIDEO") {
    if (changed || old.muted !== p.muted) el.muted = p.muted;
    if (el.volume !== p.volume) el.volume = p.volume;
    if (changed || old.speed !== p.speed) el.defaultPlaybackRate = el.playbackRate = p.speed || 1;
    if (changed || old.paused !== p.paused || (!p.paused && el.paused && !el.pendingPlay)) playVideo(el, p);
  } else if (el.scene?.running && !el.rebuild) {
    applyScene(el.scene, p, old);
  } else if (el.tagName === "IFRAME" && el.ready) {
    updateWeb(el, p, old);
  }
  capture(p);
  updateActivity();
}

function playVideo(v, p) {
  if (p.paused) {
    v.pendingPlay = null;
    v.pause();
    return;
  }
  const attempt = v.pendingPlay = v.play();
  const current = () => v === el && v.pendingPlay === attempt && !cur.paused;
  attempt.catch((e) => {
    // An old autoplay refusal can arrive after a pause, resume or switch to loopback.
    if (e?.name !== "NotAllowedError" || !current()) return;
    v.muted = true;
    return v.play().catch((e) => { if (current()) report(`play() refused: ${e}`); });
  }).finally(() => { if (v.pendingPlay === attempt) v.pendingPlay = null; });
}

function applyScene(scene, p, old) {
  scene.speed = p.speed || 1;
  scene.fps = p.sceneFps || 30;
  if (old && old.sceneFps !== p.sceneFps) measure(null);
  if (p.paused && !old?.paused) scene.setPaused(true);
  if (old?.muted !== p.muted || old?.volume !== p.volume) scene.setAudio?.(p.muted, p.volume);
  if (!p.paused && old?.paused !== false) scene.setPaused(false);
}

const post = (frame, msg) => { try { frame.contentWindow.postMessage({ backdrop: msg }, "*"); } catch {} };

function webReady(frame) {
  frame.ready = true;
  frame.lastMedia = undefined;
  updateWeb(frame, cur);
}

function updateWeb(frame, p, old) {
  if (!old || old.paused !== p.paused || old.muted !== p.muted || old.volume !== p.volume || old.speed !== p.speed) {
    post(frame, { paused: p.paused, muted: p.muted, volume: p.volume, speed: p.speed });
  }
  if (!old || !sameProps(old, p)) sendProps(frame, p);
}

// The page's properties as Wallpaper Engine passes them: every one from its project.json, each
// with the user's value in place of the default.
async function sendProps(frame, p) {
  const request = frame.propsRequest = {};
  frame.schema ??= fetch(url(p.src.replace(/[^/]*$/, "") + "project.json"), { signal: frame.requests.signal })
    .then((r) => r.json()).then((j) => j?.general?.properties ?? {}, () => ({}));
  const schema = await frame.schema;
  if (el !== frame || request !== frame.propsRequest) return;
  const props = {};
  for (const [k, def] of Object.entries(schema)) {
    if (!def || typeof def !== "object") continue;
    props[k] = { ...def, value: k in (p.properties ?? {}) ? p.properties[k] : def.value };
  }
  post(frame, { type: "props", data: props });
}

// What webshim.js says a page wants: the audio levels, or what's playing.
addEventListener("message", (e) => {
  if (el?.tagName !== "IFRAME" || e.source !== el.contentWindow) return;
  const m = e.data?.backdropShim;
  if (!m || typeof m !== "object") return;
  if (m.stats && typeof m.stats === "object" && !cur.paused) el.stats = m.stats;
  if (m.ready) webReady(el);
  // A new document can load in the same iframe without the previous one's listeners.
  if (m.ready || m.wantsAudio || m.wantsMedia) {
    if (m.wantsAudio != null) el.wantsAudio = !!m.wantsAudio;
    if (m.wantsMedia != null) el.wantsMedia = !!m.wantsMedia;
    updateActivity();
  }
});

// A poll exists only while the current wallpaper needs it. Skip ticks when IPC is slow,
// and ignore replies from before a pause or a layer change, even after a quick resume.
function poll(command, ms, deliver, args) {
  let current, timer;
  return (node) => {
    if (current === node) return;
    clearInterval(timer);
    current = node;
    if (!node) return;
    let busy = false;
    const id = timer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        const data = await invoke(command, args?.(node)).catch(() => null);
        if (current === node && timer === id) await deliver(node, data);
      } finally { busy = false; }
    }, ms);
  };
}

// Windows behind the desktop icons don't receive mouse events.
const pointer = poll("cursor_position", 50, (node, pos) => {
  if (!pos) return;
  const [x, y, w, h] = cur.rect;
  node.scene.setPointer(Math.min(1, Math.max(0, (pos[0] - x) / w)), Math.min(1, Math.max(0, (pos[1] - y) / h)), pos[2]);
});

// Asking for levels is what keeps loopback capture running.
const spectrum = poll("audio_spectrum", 33, (node, levels) => {
  if (!levels) return;
  if (node.scene) node.scene.setSpectrum(levels);
  else post(node, { type: "audio", data: levels });
});

const media = poll("now_playing", 2000, (node, now) => {
  if (node.scene) return node.scene.setMedia(now);
  // Album covers are data URLs. Keep one per track and don't copy it into the page
  // every two seconds while nothing has changed.
  if (now?.cover) { node.cover = now.cover; node.coverTrack = now.track; }
  if (now && now.track === node.coverTrack) now.cover = node.cover;
  const last = node.lastMedia;
  if (now === last || (now && last && now.track === last.track && now.playing === last.playing &&
      now.album === last.album && now.cover === last.cover)) return;
  node.lastMedia = now;
  post(node, { type: "media", data: now });
}, (node) => ({ have: (node.scene || node).coverTrack ?? null }));

function updateActivity() {
  const playing = !cur.paused && !el.rebuild && (el.scene?.running || el.tagName === "VIDEO" || el.tagName === "IFRAME");
  const target = el.scene || el;
  pointer(playing && el.wantsPointer && cur.rect ? el : null);
  spectrum(playing && target.wantsAudio ? el : null);
  media(playing && target.wantsMedia ? el : null);
  // A still scene intentionally draws once. Measuring that as low FPS would mark it heavy.
  measure(playing && !el.scene?.still ? el : null);
}

// Sample the first full 20 s of playback and each 20 s after that. Pauses discard the
// partial sample so time asleep doesn't count against the frame rate.
let measured, statsTimer;
function measure(node) {
  if (measured === node) return;
  clearInterval(statsTimer);
  measured = node;
  if (!node) return;
  if (node.scene) node.scene.stats = { frames: 0, ms: 0 };
  if (node.tagName === "IFRAME") node.stats = null;
  let at = performance.now(), quality = node.getVideoPlaybackQuality?.();
  statsTimer = setInterval(() => {
    const now = performance.now(), secs = (now - at) / 1000;
    const q = node.getVideoPlaybackQuality?.();
    let stats;
    if (node.scene) {
      const st = node.scene.stats;
      if (st.frames) stats = { ms: st.ms / st.frames, fps: st.frames / secs, dropped: 0 };
      node.scene.stats = { frames: 0, ms: 0 };
    } else if (q && q.totalVideoFrames > quality.totalVideoFrames) {
      const n = q.totalVideoFrames - quality.totalVideoFrames;
      stats = { ms: 0, fps: n / secs, dropped: (q.droppedVideoFrames - quality.droppedVideoFrames) / n };
    } else if (node.tagName === "IFRAME" && node.stats) {
      stats = { ms: node.stats.busy, fps: node.stats.fps, dropped: 0 };
      node.stats = null;
    }
    if (stats && secs > 0) invoke("player_stats", { id: cur.src.split("/")[0], ...stats }).catch(() => {});
    at = now;
    quality = q;
  }, 20000);
}

// Subscribe before asking for the initial assignment. A newer event wins a race with init.
me.listen("player:update", (e) => show(e.payload)).catch(report).then(() => invoke("player_init")).then((p) => {
  if (cur) return;
  if (!p) report("no wallpaper assigned to this window");
  show(p);
}, report);
document.addEventListener("contextmenu", (e) => e.preventDefault());
