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

function url(src, base = BASE) {
  return base + src.split("/").map(encodeURIComponent).join("/");
}

// Each wallpaper is one `.layer` element. A new one fades in over the old once it can show
// something, and then every other layer goes, so nothing is left playing underneath, however
// quickly wallpapers change and whether or not the new one loads.
function swap(p) {
  let next;
  if (p.kind === "video") {
    next = document.createElement("video");
    next.loop = true;
    next.muted = true;
    next.playsInline = true;
    next.preload = "auto";
    next.disablePictureInPicture = true;
    next.addEventListener("loadeddata", () => reveal(next), { once: true });
    next.addEventListener("loadedmetadata", () => { if (cur && el === next) applyFit(cur); });
    let usedFallback = false;
    next.addEventListener("error", () => {
      const why = next.error?.message || next.error?.code;
      if (!usedFallback && p.fallback) {
        // Some WebViews can't stream video from a custom protocol; the loopback server always works.
        usedFallback = true;
        report(`media:// couldn't play ${p.src} (${why}); switching to loopback`);
        next.dataset.base = p.fallback;
        next.src = url(p.src, p.fallback);
        if (el === next && cur) show(cur);
        return;
      }
      report(`can't play ${p.src}: ${why}`);
      // Black rather than the previous wallpaper, which would look like the change didn't happen.
      reveal(next);
    });
    next.src = url(p.src);
  } else if (p.kind === "scene") {
    next = document.createElement("canvas");
    const scene = new WE.Scene(next, { base: url(p.src), stock: `${BASE}we-assets/`, log: report, screen: [p.rect[2], p.rect[3]], properties: p.properties });
    next.scene = scene;
    const canvas = next;
    // A GPU reset or driver update takes the WebGL context away. The scene is rebuilt on a new
    // canvas once the GPU is back, or after a few seconds if the browser never says so.
    let rebuild = null;
    canvas.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
      if (scene.destroyed || el !== canvas || !cur) return;
      report(`scene ${p.src}: lost the WebGL context; rebuilding`);
      const again = () => { clearTimeout(rebuild); if (el === canvas && cur) { swap(cur); show(cur); } };
      rebuild = setTimeout(again, 5000);
      canvas.addEventListener("webglcontextrestored", again, { once: true });
    });
    scene.load().then(() => {
      if (el !== canvas) return;
      show(cur);
      scene.start();
      reveal(canvas);
      for (const w of scene.warnings.slice(0, 40)) report(`${p.src}: ${w}`);
    }, (e) => {
      report(`scene ${p.src} failed: ${e.message || e}`);
      scene.destroy();
      if (el === canvas) showPreview(p, canvas);
    });
  } else if (p.kind === "web") {
    next = document.createElement("iframe");
    next.setAttribute("allow", "autoplay; fullscreen");
    // Pages from media:// count as the app itself and could call its commands, so a wallpaper runs
    // on the loopback server's origin (see loopback.rs). Without it, it gets an opaque origin.
    next.setAttribute("sandbox", p.web ? "allow-scripts allow-same-origin allow-forms allow-pointer-lock" : "allow-scripts");
    const frame = next;
    next.addEventListener("load", () => { reveal(frame); if (cur && el === frame) show(cur); }, { once: true });
    next.src = url(p.src, p.web || BASE);
  } else {
    next = document.createElement("img");
    next.src = url(p.src);
    const img = next;
    next.decode().then(() => { if (cur && el === img) applyFit(cur); reveal(img); }, () => reveal(img));
  }
  next.className = "layer";
  document.body.appendChild(next);
  el = next;
}

function reveal(node) {
  requestAnimationFrame(() => {
    // Superseded before it could show: the newer layer will clear it.
    if (node !== el) return;
    node.classList.add("on");
    setTimeout(() => {
      for (const n of document.querySelectorAll(".layer")) if (n !== node && n !== el) dispose(n);
    }, 700);
  });
}

// A scene that can't run still has a picture of itself, which takes the canvas's place.
async function showPreview(p, canvas) {
  const project = await fetch(url(`${p.src}project.json`)).then((r) => r.json()).catch(() => null);
  if (el !== canvas) return;
  if (!project?.preview) return reveal(canvas);
  const img = document.createElement("img");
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
  }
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
  el.scene?.setFit(fit, innerWidth, innerHeight);
}
addEventListener("resize", () => { if (cur && el?.scene) applyFit(cur); });

// A full-size frame of the wallpaper becomes the system wallpaper underneath, so the desktop
// matches before the player starts. A separate element does the grab so the visible one is never
// switched to CORS mode.
const captured = new Set();
// Grabs that failed, by item, so a file that never decodes isn't tried on every update.
const captureFailures = new Map();
function capture(p) {
  const id = p.capture;
  if (!id || captured.has(id) || (captureFailures.get(id) || 0) >= 3) return;
  captured.add(id);
  // The element showing this wallpaper now; the timers below check it's still the one on screen.
  const node = el;
  const failed = (e) => {
    captured.delete(id);
    captureFailures.set(id, (captureFailures.get(id) || 0) + 1);
    report(`no still frame for ${p.src}: ${e}`);
  };
  if (p.kind === "scene") {
    // The frame comes from the renderer, once the scene has had time to settle.
    setTimeout(() => {
      const scene = node.scene;
      if (el !== node || !scene?.running) { captured.delete(id); return; }
      invoke("save_frame", { id, data: scene.frameDataUrl() }).catch(failed);
    }, 4000);
    return;
  }
  // Waits a moment so the visible player has settled on media:// or the loopback fallback.
  setTimeout(() => {
    if (el !== node) { captured.delete(id); return; }
    const base = node.dataset.base || BASE;
    grab(url(p.src, base), p.kind)
      .catch((e) => (p.fallback && base !== p.fallback ? grab(url(p.src, p.fallback), p.kind) : Promise.reject(e)))
      .then((data) => invoke("save_frame", { id, data }))
      .catch(failed);
  }, 2500);
}

function grab(src, kind) {
  return new Promise((resolve, reject) => {
    let g;
    const timer = setTimeout(() => { done(); reject("timeout"); }, 20000);
    const done = () => { clearTimeout(timer); if (g?.tagName === "VIDEO") { g.removeAttribute("src"); g.load(); } };
    const draw = (w, h) => {
      // Big enough for a 4K screen, small enough to stay a few MB.
      const k = Math.min(1, 3840 / Math.max(w, h));
      const c = document.createElement("canvas");
      c.width = Math.round(w * k);
      c.height = Math.round(h * k);
      c.getContext("2d").drawImage(g, 0, 0, c.width, c.height);
      done();
      try { resolve(c.toDataURL("image/jpeg", 0.9)); } catch (e) { reject(e); }
    };
    if (kind === "video") {
      g = document.createElement("video");
      g.crossOrigin = "anonymous";
      g.muted = true;
      g.preload = "auto";
      g.onloadedmetadata = () => { g.currentTime = Math.min(1, (g.duration || 2) / 2); };
      g.onseeked = () => draw(g.videoWidth, g.videoHeight);
      g.onerror = () => { done(); reject("can't decode"); };
    } else {
      g = new Image();
      g.crossOrigin = "anonymous";
      g.onload = () => draw(g.naturalWidth, g.naturalHeight);
      g.onerror = () => { done(); reject("can't decode"); };
    }
    g.src = src;
  });
}

const sameProps = (a, b) => JSON.stringify(a?.properties ?? {}) === JSON.stringify(b?.properties ?? {});

function show(p) {
  if (!p) return;
  // A scene reads its properties as it loads, so new values mean loading it again; an HTML page
  // gets them live (below).
  if (!cur || cur.src !== p.src || cur.kind !== p.kind || (p.kind === "scene" && !sameProps(cur, p))) swap(p);
  // A pause or resume starts the cost measurement over (see below).
  if (cur?.paused !== p.paused) measured.node = null;
  cur = p;
  document.getElementById("shades").replaceChildren(...p.shade.map((s) => {
    const strip = document.createElement("div");
    strip.className = "shade";
    strip.style.cssText = `left:${s.left}%;width:${s.width}%;bottom:${s.bottom}%`;
    return strip;
  }));
  applyFit(p);
  capture(p);
  if (el.tagName === "VIDEO") {
    el.muted = p.muted;
    el.volume = p.volume;
    el.defaultPlaybackRate = el.playbackRate = p.speed || 1;
    const v = el;
    if (p.paused) v.pause();
    else {
      v.play().catch((e) => {
        // Only an autoplay refusal is worth retrying muted. pause() or a new src while play() is
        // pending rejects it too, and that must not start the video again.
        if (e?.name !== "NotAllowedError" || v !== el || cur?.paused) return;
        v.muted = true;
        v.play().catch((e) => report(`play() refused: ${e}`));
      });
    }
  } else if (el.scene) {
    el.scene.speed = p.speed || 1;
    el.scene.setAudio?.(p.muted, p.volume);
    el.scene.setPaused(p.paused);
  } else if (el.tagName === "IFRAME") {
    // HTML wallpapers can listen for this to stop their animation loop; webshim.js also acts on it.
    post(el, { paused: p.paused, muted: p.muted, volume: p.volume, speed: p.speed });
    sendProps(el, p);
  }
}

const post = (frame, msg) => { try { frame.contentWindow.postMessage({ backdrop: msg }, "*"); } catch {} };

// The page's properties as Wallpaper Engine passes them: every one from its project.json, each
// with the user's value in place of the default.
async function sendProps(frame, p) {
  frame.schema ??= fetch(url(p.src.replace(/[^/]*$/, "") + "project.json")).then((r) => r.json()).then((j) => j?.general?.properties ?? {}, () => ({}));
  const schema = await frame.schema;
  if (el !== frame) return;
  const props = {};
  for (const [k, def] of Object.entries(schema)) {
    if (!def || typeof def !== "object") continue;
    props[k] = { ...def, value: k in (cur?.properties ?? {}) ? cur.properties[k] : def.value };
  }
  post(frame, { type: "props", data: props });
}

// What webshim.js says a page wants: the audio levels, or what's playing.
addEventListener("message", (e) => {
  if (el?.tagName !== "IFRAME" || e.source !== el.contentWindow) return;
  const m = e.data?.backdropShim;
  if (!m || typeof m !== "object") return;
  if (m.stats && typeof m.stats === "object") el.stats = m.stats;
  if (m.wantsAudio) el.wantsAudio = true;
  if (m.wantsMedia) el.wantsMedia = true;
  if (m.ready && cur) show(cur);
});

// Scenes with parallax or cursor effects need the mouse, which never reaches a window behind the
// desktop icons, so they ask where it is.
setInterval(async () => {
  const scene = el?.scene;
  if (!scene?.running || scene.paused || !cur?.rect) return;
  const pos = await invoke("cursor_position").catch(() => null);
  if (!pos) return;
  const [x, y, w, h] = cur.rect;
  scene.setPointer(Math.min(1, Math.max(0, (pos[0] - x) / w)), Math.min(1, Math.max(0, (pos[1] - y) / h)), pos[2]);
}, 50);

// Scenes that react to music get what's playing on the computer. Asking is what keeps capture
// running, so it stops by itself when no such scene is on screen.
setInterval(async () => {
  const node = el;
  if (node?.tagName === "IFRAME" && node.wantsAudio && !cur?.paused) {
    const levels = await invoke("audio_spectrum").catch(() => null);
    if (levels && node === el) post(node, { type: "audio", data: levels });
    return;
  }
  const scene = node?.scene;
  if (!scene?.running || scene.paused || !scene.wantsAudio) return;
  const levels = await invoke("audio_spectrum").catch(() => null);
  if (levels) scene.setSpectrum(levels);
}, 33);

setInterval(async () => {
  const node = el;
  if (node?.tagName === "IFRAME" && node.wantsMedia && !cur?.paused) {
    // A page has no cover cache of its own to speak of, so it gets the cover with every change.
    const now = await invoke("now_playing", { have: node.coverTrack ?? null }).catch(() => null);
    if (node !== el) return;
    if (now?.cover) { node.cover = now.cover; node.coverTrack = now.track; }
    post(node, { type: "media", data: now && { ...now, cover: now.cover ?? (now.track === node.coverTrack ? node.cover : null) } });
    return;
  }
  const scene = node?.scene;
  if (!scene?.running || scene.paused || !scene.wantsMedia) return;
  scene.setMedia(await invoke("now_playing", { have: scene.coverTrack ?? null }).catch(() => null));
}, 2000);

// What the wallpaper costs to show, every 20 s while it plays (see Cost in common.rs). Paused
// stretches start the count again, so they don't make a wallpaper look light.
let measured = { node: null, at: 0, frames: 0, dropped: 0 };
setInterval(() => {
  const node = el, now = performance.now();
  const fresh = measured.node !== node || cur?.paused;
  const secs = (now - measured.at) / 1000;
  const q = node?.tagName === "VIDEO" ? node.getVideoPlaybackQuality?.() : null;
  let stats = null;
  if (!fresh && cur && secs > 0) {
    if (node.scene?.stats?.frames) {
      const st = node.scene.stats;
      stats = { ms: st.ms / st.frames, fps: st.frames / secs, dropped: 0 };
    } else if (q && q.totalVideoFrames > measured.frames) {
      const n = q.totalVideoFrames - measured.frames;
      stats = { ms: 0, fps: n / secs, dropped: (q.droppedVideoFrames - measured.dropped) / n };
    } else if (node.tagName === "IFRAME" && node.stats) {
      stats = { ms: node.stats.busy, fps: node.stats.fps, dropped: 0 };
    }
  }
  if (stats) invoke("player_stats", { id: cur.src.split("/")[0], ...stats }).catch(() => {});
  if (node?.scene) node.scene.stats = { frames: 0, ms: 0 };
  measured = { node, at: now, frames: q?.totalVideoFrames ?? 0, dropped: q?.droppedVideoFrames ?? 0 };
}, 20000);

me.listen("player:update", (e) => show(e.payload));
invoke("player_init").then((p) => { if (!p) report("no wallpaper assigned to this window"); show(p); }, report);
document.addEventListener("contextmenu", (e) => e.preventDefault());
