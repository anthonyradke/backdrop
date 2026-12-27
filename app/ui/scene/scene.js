// Plays Wallpaper Engine scene wallpapers with WebGL2. A scene is a list of objects drawn in order:
// images run through chains of shader effects into layer framebuffers and land on the scene
// framebuffer, alongside particles and text. As in the engine, every framebuffer has the top of the
// picture in its first row, so textures and effects agree, and the final copy to the canvas flips it.
"use strict";
var WE = window.WE || (window.WE = {});

// ---------- files ----------

// Layers a scene's scripts may create over its life; more is a script stuck in a loop.
const MAX_SCRIPT_LAYERS = 2000;

// At most one extra 4K RGBA8 frame's worth of scratch textures can stay with their layers.
const MAX_CACHED_BYTES = 32 * 1024 * 1024;

// Looks a file up in the scene, then in the effects it uses, then in Wallpaper Engine's own assets.
class Assets {
  constructor(base, stock, signal) {
    this.base = base;
    this.stock = stock;
    this.signal = signal;
    this.effectRoots = [];
    this.cache = new Map();
  }
  roots() { return [this.base, ...this.effectRoots, this.stock].filter((r) => r != null); }
  addEffectRoot(root) { if (!this.effectRoots.includes(root)) this.effectRoots.push(root); }
  // Effect folders join the search path as they're found, so a miss isn't remembered. Only text
  // (JSON, shaders) stays cached: binary files are decoded once by their caller (the texture cache,
  // the font cache), and keeping their bytes too would double the scene's memory.
  async find(path, keep = true) {
    if (this.signal?.aborted) return null;
    const hit = this.cache.get(path);
    if (hit) return hit;
    const url = (root) => root + path.split("/").map(encodeURIComponent).join("/");
    for (const root of this.roots()) {
      let r = null;
      try { r = await fetch(url(root), { signal: this.signal }); } catch {}
      if (this.signal?.aborted) return null;
      if (r && r.ok) {
        const buf = await r.arrayBuffer();
        if (this.signal?.aborted) return null;
        if (keep) this.cache.set(path, buf);
        return buf;
      }
    }
    return null;
  }
  async bytes(path) { const b = await this.find(path, false); return b && new Uint8Array(b); }
  async text(path) {
    const b = await this.find(path);
    return b && new TextDecoder().decode(b).replace(/^﻿/, "");
  }
  async json(path) {
    const t = await this.text(path);
    if (t == null) return null;
    try { return JSON.parse(t); } catch {}
    // Hand-edited files have comments and trailing commas, which the engine reads anyway.
    try { return JSON.parse(looseJson(t)); } catch { return null; }
  }
  url(root, path) { return root + path.split("/").map(encodeURIComponent).join("/"); }
}

function looseJson(t) {
  let out = "", i = 0;
  while (i < t.length) {
    const c = t[i];
    if (c === '"') {
      const start = i++;
      while (i < t.length && t[i] !== '"') i += t[i] === "\\" ? 2 : 1;
      out += t.slice(start, ++i);
    } else if (c === "/" && t[i + 1] === "/") {
      while (i < t.length && t[i] !== "\n") i++;
    } else if (c === "/" && t[i + 1] === "*") {
      i = t.indexOf("*/", i + 2);
      i = i < 0 ? t.length : i + 2;
    } else { out += c; i++; }
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

// ---------- math ----------

const M = {
  identity: () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  // Depth runs far enough that nothing in a 2D scene is ever clipped for being in front or behind.
  ortho: (l, r, b, t) => [2 / (r - l), 0, 0, 0, 0, 2 / (t - b), 0, 0, 0, 0, -1e-5, 0, -(r + l) / (r - l), -(t + b) / (t - b), 0, 1],
  scale: (x, y, z) => [x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0, 0, 0, 0, 1],
  rotateX(a) { const c = Math.cos(a), s = Math.sin(a); return [1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 0, 0, 0, 1]; },
  lookAt(eye, center, up) {
    const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    const norm = (v) => { const l = Math.hypot(...v) || 1; return v.map((x) => x / l); };
    const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const f = norm(sub(center, eye)), s = norm(cross(f, up)), u = cross(s, f);
    return [s[0], u[0], -f[0], 0, s[1], u[1], -f[1], 0, s[2], u[2], -f[2], 0, -dot(s, eye), -dot(u, eye), dot(f, eye), 1];
  },
  perspective(fovY, aspect, near, far) {
    const f = 1 / Math.tan(fovY / 2), a = (far + near) / (near - far), b = (2 * far * near) / (near - far);
    return [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, a, -1, 0, 0, b, 0];
  },
  rotateY(a) { const c = Math.cos(a), s = Math.sin(a); return [c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1]; },
  mul(a, b) {
    const o = new Array(16);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
      o[c * 4 + r] = a[r] * b[c * 4] + a[r + 4] * b[c * 4 + 1] + a[r + 8] * b[c * 4 + 2] + a[r + 12] * b[c * 4 + 3];
    }
    return o;
  },
  translate: (x, y, z = 0) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1],
  rotateZ(a) { const c = Math.cos(a), s = Math.sin(a); return [c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]; },
  invert(m) {
    const [a, b, c, d, e, f, g, h, i, j, k, l, n, o, p, q] = m;
    const s0 = a * f - b * e, s1 = a * g - c * e, s2 = a * h - d * e, s3 = b * g - c * f, s4 = b * h - d * f, s5 = c * h - d * g;
    const c5 = k * q - l * p, c4 = j * q - l * o, c3 = j * p - k * o, c2 = i * q - l * n, c1 = i * p - k * n, c0 = i * o - j * n;
    const det = s0 * c5 - s1 * c4 + s2 * c3 + s3 * c2 - s4 * c1 + s5 * c0;
    if (!det) return M.identity();
    const r = 1 / det;
    return [
      (f * c5 - g * c4 + h * c3) * r, (-b * c5 + c * c4 - d * c3) * r, (o * s5 - p * s4 + q * s3) * r, (-j * s5 + k * s4 - l * s3) * r,
      (-e * c5 + g * c2 - h * c1) * r, (a * c5 - c * c2 + d * c1) * r, (-n * s5 + p * s2 - q * s1) * r, (i * s5 - k * s2 + l * s1) * r,
      (e * c4 - f * c2 + h * c0) * r, (-a * c4 + b * c2 - d * c0) * r, (n * s4 - o * s2 + q * s0) * r, (-i * s4 + j * s2 - l * s0) * r,
      (-e * c3 + f * c1 - g * c0) * r, (a * c3 - b * c1 + c * c0) * r, (-n * s3 + o * s1 - p * s0) * r, (i * s3 - j * s1 + k * s0) * r,
    ];
  },
};
WE.M = M;

// ---------- keyframe animation ----------

function bezierAt(k0, k1, frame) {
  const span = k1.frame - k0.frame;
  if (span <= 0) return k1.value;
  const hasCurve = k0.front?.enabled && k1.back?.enabled;
  if (!hasCurve) return k0.value + (k1.value - k0.value) * ((frame - k0.frame) / span);
  const x1 = k0.frame + k0.front.x, y1 = k0.value + k0.front.y, x2 = k1.frame + k1.back.x, y2 = k1.value + k1.back.y;
  const curve = (p0, p1, p2, p3, t) => { const u = 1 - t; return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3; };
  let lo = 0, hi = 1;
  for (let i = 0; i < 16; i++) {
    const t = (lo + hi) / 2;
    if (curve(k0.frame, x1, x2, k1.frame, t) < frame) lo = t; else hi = t;
  }
  return curve(k0.value, y1, y2, k1.value, (lo + hi) / 2);
}

function channelAt(keys, frame) {
  if (!keys.length) return 0;
  if (frame <= keys[0].frame) return keys[0].value;
  for (let i = 1; i < keys.length; i++) if (frame <= keys[i].frame) return bezierAt(keys[i - 1], keys[i], frame);
  return keys[keys.length - 1].value;
}

WE.sampleAnimation = function (anim, time) {
  const o = anim.options || {};
  const len = o.length || 1, fps = o.fps || 30;
  let frame = time * fps;
  if (o.mode === "single") frame = Math.min(frame, len);
  else if (o.mode === "mirror") { const c = frame % (len * 2); frame = c > len ? len * 2 - c : c; } else frame %= len;
  const out = [];
  for (const k of ["c0", "c1", "c2", "c3"]) if (anim[k]) out.push(channelAt(anim[k], frame));
  return out;
};

// ---------- GPU helpers ----------

function readsScene(name) {
  return name === "_rt_FullFrameBuffer" || name === "_rt_MipMappedFrameBuffer";
}

function poolKey(w, h) {
  return `${Math.round(w)}x${Math.round(h)}`;
}

class Target {
  constructor(gl, width, height, float) {
    this.gl = gl;
    this.width = Math.max(1, Math.round(width));
    this.height = Math.max(1, Math.round(height));
    this.tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    if (float) gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, this.width, this.height);
    else gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, this.width, this.height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.tex, 0);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }
  get texWidth() { return this.width; }
  get texHeight() { return this.height; }
  delete() { this.gl.deleteFramebuffer(this.fb); this.gl.deleteTexture(this.tex); }
}

function solidTexture(gl, rgba) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(rgba));
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  return { tex, width: 1, height: 1, texWidth: 1, texHeight: 1, format: 0, flags: 0 };
}

async function uploadTex(scene, parsed, name) {
  const gl = scene.gl, F = WE.TEX_FORMAT;
  const out = { name, tex: null, width: parsed.width, height: parsed.height, texWidth: parsed.texWidth, texHeight: parsed.texHeight, format: parsed.format, flags: parsed.flags, frames: parsed.frames, images: [] };
  const clamp = !!(parsed.flags & WE.TEX_FLAGS.CLAMP), nearest = !!(parsed.flags & WE.TEX_FLAGS.NO_INTERPOLATION);
  const params = (mips) => {
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, nearest ? gl.NEAREST : gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, nearest ? gl.NEAREST : mips > 1 ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, clamp ? gl.CLAMP_TO_EDGE : gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, clamp ? gl.CLAMP_TO_EDGE : gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, Math.max(0, mips - 1));
  };
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  if (parsed.mp4) {
    const blob = new Blob([parsed.images[0][0].data], { type: "video/mp4" });
    const video = document.createElement("video");
    video.src = URL.createObjectURL(blob);
    video.loop = true; video.muted = true; video.playsInline = true;
    out.video = video;
    out.tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, out.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    params(1);
    video.play().catch(() => {});
    scene.videos.push(out);
    return out;
  }
  for (const mips of parsed.images) {
    if (scene.destroyed || scene.opts.signal?.aborted) return scene.white;
    let tex;
    if (parsed.fif >= 0 && !parsed.mp4) {
      // A whole PNG or JPEG file inside the container. Textures load in parallel, so nothing may
      // stay bound across this await.
      const bmp = await createImageBitmap(new Blob([mips[0].data]), { premultiplyAlpha: "none", colorSpaceConversion: "none" });
      try {
        if (scene.destroyed || scene.opts.signal?.aborted) return scene.white;
        tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, bmp);
        if (!out.images.length) { out.texWidth = bmp.width; out.texHeight = bmp.height; }
      } finally { bmp.close(); }
      params(1);
    } else {
      tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      mips.forEach((m, level) => uploadLevel(scene, parsed.format, level, m));
      params(uploadableMips(mips));
    }
    out.images.push(tex);
  }
  out.tex = out.images[0];
  return out;
}

function uploadableMips(mips) {
  // A broken chain would leave the texture incomplete (black), so stop at the first gap.
  let n = 1;
  while (n < mips.length && mips[n].width === Math.max(1, mips[n - 1].width >> 1) && mips[n].height === Math.max(1, mips[n - 1].height >> 1)) n++;
  return n;
}

// Half floats as a Uint16Array. Uncompressed mip data sits at an odd offset inside the .tex file,
// which a Uint16Array view can't start at, so it's copied then.
function halfFloats(d) {
  return d.byteOffset & 1 ? new Uint16Array(d.slice().buffer, 0, d.length >> 1) : new Uint16Array(d.buffer, d.byteOffset, d.length >> 1);
}

function uploadLevel(scene, format, level, m) {
  const gl = scene.gl, F = WE.TEX_FORMAT, w = m.width, h = m.height, d = m.data;
  const s3 = scene.ext.s3tc, bptc = scene.ext.bptc;
  if (format === F.DXT1 || format === F.DXT3 || format === F.DXT5) {
    if (s3) {
      const internal = format === F.DXT1 ? s3.COMPRESSED_RGBA_S3TC_DXT1_EXT : format === F.DXT3 ? s3.COMPRESSED_RGBA_S3TC_DXT3_EXT : s3.COMPRESSED_RGBA_S3TC_DXT5_EXT;
      gl.compressedTexImage2D(gl.TEXTURE_2D, level, internal, w, h, 0, d);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, level, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, WE.decodeDXT(d, w, h, format));
    }
  } else if (format === F.BC7) {
    if (!bptc) throw new Error("BC7 textures need EXT_texture_compression_bptc, which this GPU doesn't offer");
    gl.compressedTexImage2D(gl.TEXTURE_2D, level, bptc.COMPRESSED_RGBA_BPTC_UNORM_EXT, w, h, 0, d);
  } else if (format === F.RG8) {
    gl.texImage2D(gl.TEXTURE_2D, level, gl.RG8, w, h, 0, gl.RG, gl.UNSIGNED_BYTE, d);
  } else if (format === F.R8) {
    gl.texImage2D(gl.TEXTURE_2D, level, gl.R8, w, h, 0, gl.RED, gl.UNSIGNED_BYTE, d);
  } else if (format === F.R16F) {
    gl.texImage2D(gl.TEXTURE_2D, level, gl.R16F, w, h, 0, gl.RED, gl.HALF_FLOAT, halfFloats(d));
  } else if (format === F.RG16F) {
    gl.texImage2D(gl.TEXTURE_2D, level, gl.RG16F, w, h, 0, gl.RG, gl.HALF_FLOAT, halfFloats(d));
  } else if (format === F.RGBA16F) {
    gl.texImage2D(gl.TEXTURE_2D, level, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, halfFloats(d));
  } else {
    gl.texImage2D(gl.TEXTURE_2D, level, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, d);
  }
}

function setUniform(gl, u, v) {
  const n = Array.isArray(v) || ArrayBuffer.isView(v) ? v : [v];
  switch (u.type) {
    case gl.FLOAT: u.size > 1 ? gl.uniform1fv(u.loc, n) : gl.uniform1f(u.loc, n[0] ?? 0); break;
    case gl.FLOAT_VEC2: gl.uniform2fv(u.loc, fill(n, 2 * u.size)); break;
    case gl.FLOAT_VEC3: gl.uniform3fv(u.loc, fill(n, 3 * u.size)); break;
    case gl.FLOAT_VEC4: gl.uniform4fv(u.loc, fill(n, 4 * u.size)); break;
    case gl.INT: case gl.BOOL: gl.uniform1i(u.loc, n[0] ?? 0); break;
    case gl.FLOAT_MAT4: gl.uniformMatrix4fv(u.loc, false, fill(n, 16 * u.size)); break;
    case gl.FLOAT_MAT3: gl.uniformMatrix3fv(u.loc, false, fill(n, 9 * u.size)); break;
    case gl.FLOAT_MAT4x3: gl.uniformMatrix4x3fv(u.loc, false, fill(n, 12 * u.size)); break;
  }
}

function fill(v, n) {
  if (v.length === n) return v;
  const o = new Float32Array(n);
  for (let i = 0; i < n; i++) o[i] = v[i] ?? (v.length === 1 ? v[0] : 0);
  return o;
}

// ---------- layers ----------

// Passes share these names with the shaders' `g_` uniforms that aren't set per material.
function sharedUniforms(scene) {
  // Dimensions and the backing arrays for lights, parallax and audio live with the scene.
  const values = scene.frameUniforms || {
    g_Screen: [scene.width, scene.height, scene.width / scene.height],
    g_ParallaxPosition: scene.parallax,
    g_TexelSize: [1 / scene.width, 1 / scene.height],
    g_TexelSizeHalf: [0.5 / scene.width, 0.5 / scene.height],
    g_LightAmbientColor: scene.ambient,
    g_LightSkylightColor: scene.skylight,
    g_EyePosition: [0, 0, 1],
    g_ViewUp: [0, 1, 0],
    g_ViewRight: [1, 0, 0],
    g_OrientationUp: [0, 1, 0],
    g_OrientationRight: [1, 0, 0],
    g_OrientationForward: [0, 0, 1],
    g_NormalModelMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    g_EffectTextureProjectionMatrix: scene.identity,
    g_EffectTextureProjectionMatrixInverse: scene.identity,
    g_TextureReductionScale: 1,
    g_SceneLights: scene.lightSpots, g_SceneLightColors: scene.lightColors,
    g_AudioSpectrum16Left: scene.audio16L, g_AudioSpectrum16Right: scene.audio16R,
    g_AudioSpectrum32Left: scene.audio32L, g_AudioSpectrum32Right: scene.audio32R,
    g_AudioSpectrum64Left: scene.audio64L, g_AudioSpectrum64Right: scene.audio64R,
  };
  values.g_Time = scene.time;
  values.g_Frametime = scene.dt;
  values.g_Daytime = scene.daytime;
  values.g_PointerPosition = scene.pointer;
  values.g_PointerPositionLast = scene.pointerLast;
  values.g_SceneLightCount = scene.lights.length;
  return values;
}

// What a blend-mode name means on the GPU. The separate alpha factors match the engine's.
function applyBlend(gl, mode) {
  gl.enable(gl.BLEND);
  if (mode === "translucent") gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  else if (mode === "additive") gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.SRC_ALPHA, gl.ONE);
  else gl.blendFuncSeparate(gl.ONE, gl.ZERO, gl.ONE, gl.ZERO);
}

class Layer {
  // The view this layer is seen through: flat, or the 3D camera for layers placed in space.
  camera() { return this.perspective ? this.scene.perspectiveCamera : this.scene.projection; }
  // Frees what the layer holds on the GPU when a script removes it while the scene runs. (Tearing
  // the whole scene down drops the context instead.)
  dispose() {}
  constructor(scene, data) {
    this.scene = scene;
    this.data = data;
    this.id = data.id;
    this.name = data.name || "";
    this.parent = null;
    const v = (k, d) => scene.prop(this, k, data[k], d);
    this.origin = v("origin", [0, 0, 0]);
    this.scale = v("scale", [1, 1, 1]);
    this.angles = v("angles", [0, 0, 0]);
    this.visible = scene.bool(this, "visible", data.visible, true);
    this.alpha = v("alpha", [1]);
    this.color = v("color", [1, 1, 1]);
    this.brightness = v("brightness", [1]);
    this.parallaxDepth = v("parallaxDepth", [0, 0]);
    this.size = WE.parseVec(scene.value(data.size) ?? [0, 0]);
    this.alignment = data.alignment || "center";
    this.blendMode = +(scene.value(data.colorBlendMode) ?? 0);
    this.perspective = scene.spatial || !!scene.value(data.perspective);
  }
  // Applies the parent chain the way the engine does: rotation and scale carry into the children.
  world() {
    const chain = [];
    for (let o = this, n = 0; o && n < 32; o = o.parent, n++) chain.unshift(o);
    let r = { origin: chain[0].origin.slice(0, 3), scale: chain[0].scale.slice(0, 3), angle: chain[0].angles[2] || 0 };
    for (let i = 1; i < chain.length; i++) {
      const c = chain[i], px = (c.origin[0] || 0) * r.scale[0], py = (c.origin[1] || 0) * r.scale[1];
      const cos = Math.cos(r.angle), sin = Math.sin(r.angle);
      r = {
        origin: [r.origin[0] + px * cos - py * sin, r.origin[1] + px * sin + py * cos, r.origin[2] + (c.origin[2] || 0) * r.scale[2]],
        scale: [c.scale[0] * r.scale[0], c.scale[1] * r.scale[1], c.scale[2] * r.scale[2]],
        angle: (c.angles[2] || 0) + r.angle,
      };
    }
    return r;
  }
  shown(animated) {
    for (let o = this, n = 0; o && n < 32; o = o.parent, n++)
      if (!o.visible[0] && !animated?.has(o.visible)) return false;
    return true;
  }
  render() {}
}

// One shader pass. Texture slots hold names until the frame resolves them, because framebuffers
// change hands as the chain runs.
class Pass {
  constructor(layer, spec) {
    Object.assign(this, spec);
    this.layer = layer;
    const s = layer.scene, u = this.program.uniforms;
    // The input and target textures can change each draw. Their slots and uniform locations
    // can't, so prepare those once, including the shader's unassigned white samplers.
    const slots = { 0: null, ...this.textures };
    for (const [i, name] of Object.entries(this.binds || {})) slots[i] = { rt: name };
    for (let i = 1; i < 8; i++) if (u[`g_Texture${i}`] && !slots[i]) slots[i] = null;
    this.slots = Object.entries(slots).map(([i, ref]) => {
      const name = `g_Texture${i}`;
      return {
        index: +i, ref, sampler: u[name], resolution: u[`${name}Resolution`], texture: null,
        useInput: i === "0" && !Object.hasOwn(this.binds || {}, i),
        previous: ref?.rt === "previous" || ref?.rt === "prev",
      };
    });
    const composite = (name) => typeof name === "string" && name.startsWith("_rt_imageLayerComposite_");
    if (composite(this.target) || this.slots.some((slot) => composite(slot.ref?.rt))) s.usesComposites = true;
    // Only linked uniforms count. The same shader source can also describe disabled effects.
    this.changes = !!(u.g_Time || u.g_Frametime || u.g_Daytime || u.g_PointerPosition ||
      u.g_PointerPositionLast || u.g_ParallaxPosition || Object.keys(u).some((k) => k.startsWith("g_AudioSpectrum")) ||
      this.target || this.slots.some(({ index, ref, previous, sampler }) => {
        if (!ref || previous) return false;
        if (readsScene(ref.rt)) return index === 0 || sampler;
        return ref.rt || ref.video || ref.frames?.length || ref === s.cover || ref === s.coverBefore;
      }));
  }
}

class ImageLayer extends Layer {
  async init() {
    const s = this.scene, d = this.data;
    // A shape is a quad that exists to carry effects, drawn over what's already there.
    this.model = d.image ? await s.assets.json(d.image) : d.shape ? { material: "materials/util/composelayer.json", passthrough: true } : {};
    if (!this.model) throw new Error(`model ${d.image} not found`);
    const material = await this.material();
    if (!material) throw new Error(`no material for ${this.name}`);
    await this.buildBase(material);
    this.fit();
    await this.buildEffects();
    if (this.blendMode > 0) await this.buildColorBlend();
    if (this.model.puppet) await this.buildPuppet(material.passes[0]);
  }
  // The flat sheet goes through the effects as usual, then this pass draws the result on the mesh.
  async buildPuppet(pass) {
    const s = this.scene;
    try {
      this.puppet = await WE.loadPuppet(s, this.model.puppet, this.data.animationlayers, this.uvMax);
      const n = this.puppet.bones.length;
      const combos = n ? { SKINNING: 1, BONECOUNT: n } : {};
      this.skin = await s.makePass(this, { ...pass, textures: [] }, { combos }, null, null, null);
    } catch (e) {
      this.puppet = this.skin = null;
      s.warn(`puppet on "${this.name}": ${e.message}`);
    }
  }
  async material() { return this.model.material ? this.scene.assets.json(this.model.material) : null; }
  async buildBase(material) {
    const s = this.scene;
    this.passes = [];
    const first = material.passes[0];
    this.texture = await this.baseTexture(first);
    this.base = await s.makePass(this, first, null, null, null, this.texture);
    this.blending = first.blending || "normal";
  }
  async baseTexture(pass) {
    const name = pass.textures?.[0];
    if (!name) return null;
    return this.scene.texture(name);
  }
  fit() {
    const s = this.scene, m = this.model;
    let [w, h] = this.size;
    const t = this.texture;
    if ((!w || !h) && m.solidlayer) { w = s.width; h = s.height; }
    if ((!w || !h) && t) { w = t.frames ? t.gifWidth : t.width; h = t.frames ? t.gifHeight : t.height; }
    if ((!w || !h) && m.width) { w = m.width; h = m.height; }
    if (!w || !h) { w = s.width; h = s.height; }
    if (m.fullscreen) { w = s.width; h = s.height; this.fullscreen = true; }
    this.resize(w, h);
    if (t && !t.frames) {
      this.uvMax = [t.width / t.texWidth || 1, t.height / t.texHeight || 1];
    } else this.uvMax = [1, 1];
  }
  resize(w, h) {
    this.a?.delete(); this.b?.delete(); this.cachedInput?.delete();
    this.a = this.b = this.cachedInput = null;
    this.cacheInput = false;
    this.placement = null;
    this.w = w; this.h = h;
    this.ortho = M.ortho(0, w, 0, h);
  }
  // Most layers need scratch framebuffers only while they draw, so they share a pool. A layer other
  // layers read from keeps its own.
  acquire(single = false) {
    const s = this.scene;
    if (this.kept) {
      if (!this.a) { this.a = new Target(s.gl, this.w, this.h, s.hdr); this.b = new Target(s.gl, this.w, this.h, s.hdr); }
      return [this.a, this.b];
    }
    const pair = [s.borrow(this.w, this.h)];
    if (!single) pair.push(s.borrow(this.w, this.h));
    return pair;
  }
  release(pair) {
    if (!this.kept) for (const t of pair) if (t !== this.cachedInput) this.scene.giveBack(t);
  }
  dispose() {
    this.a?.delete();
    this.b?.delete();
    this.cachedInput?.delete();
    this.a = this.b = this.cachedInput = null;
  }
  async buildEffects() {
    const s = this.scene;
    this.effects = [];
    for (const e of this.data.effects || []) {
      const visible = s.bool(this, null, e.visible, true);
      if (!visible[0] && typeof e.visible !== "object") continue;
      try {
        this.effects.push({ visible, name: e.name || "", passes: await s.makeEffect(this, e) });
      } catch (err) {
        // A broken effect just goes missing; the layer still draws.
        s.warnOnce(`effect ${e.file}: ${err.message}`);
      }
    }
  }
  async buildColorBlend() {
    const s = this.scene;
    const mat = await s.assets.json("materials/util/effectpassthrough.json");
    if (!mat) return;
    try {
      this.colorBlend = await s.makePass(this, mat.passes[0], { combos: { BLENDMODE: this.blendMode } }, null, null, null);
    } catch (e) { s.warn(`blend on "${this.name}": ${e.message}`); }
  }
  // The quad in scene space, with y flipped so the top of the scene lands in row 0.
  rect(w) {
    const s = this.scene, sw = w.scale[0] * this.w, sh = w.scale[1] * this.h;
    let [x, y] = w.origin;
    if (this.fullscreen) { x = s.width / 2; y = s.height / 2; }
    let top = y + sh / 2, bottom = y - sh / 2, left = x - sw / 2, right = x + sw / 2;
    const al = this.alignment;
    if (al.includes("top")) { top -= sh / 2; bottom -= sh / 2; } else if (al.includes("bottom")) { top += sh / 2; bottom += sh / 2; }
    if (al.includes("left")) { left += sw / 2; right += sw / 2; } else if (al.includes("right")) { left -= sw / 2; right -= sw / 2; }
    return { x0: left - s.width / 2, x1: right - s.width / 2, y0: s.height / 2 - top, y1: s.height / 2 - bottom };
  }
  screenMatrix(w, r) {
    const s = this.scene;
    const cx = (r.x0 + r.x1) / 2, cy = (r.y0 + r.y1) / 2;
    let m = this.camera();
    if (this.perspective) {
      // Standing in space: pivot on the layer's middle, at its depth, around all three axes.
      const pivot = M.mul(M.translate(cx, cy, w.origin[2] || 0), M.mul(M.rotateZ(-w.angle), M.mul(M.rotateY(this.angles[1] || 0), M.rotateX(-(this.angles[0] || 0)))));
      m = M.mul(m, M.mul(pivot, M.translate(-cx, -cy)));
    } else if (w.angle) {
      m = M.mul(m, M.mul(M.translate(cx, cy), M.mul(M.rotateZ(-w.angle), M.translate(-cx, -cy))));
    }
    if (s.parallaxOn) {
      const px = (this.parallaxDepth[0] + s.parallaxAmount) * s.parallax[0] * s.width;
      const py = (this.parallaxDepth[1] + s.parallaxAmount) * s.parallax[1] * s.width;
      m = M.mul(m, M.translate(px, py));
    }
    return m;
  }
  beforeRender() {}
  chain(animated) {
    const chain = [this.base];
    for (const e of this.effects) {
      if (e.visible[0] || animated?.has(e.visible)) for (const p of e.passes) chain.push(p);
    }
    if (this.skin) chain.push(this.skin);
    if (this.colorBlend) chain.push(this.colorBlend);
    return chain;
  }
  render() {
    if (!this.shown()) return;
    const s = this.scene, gl = s.gl;
    this.beforeRender();
    const w = this.placement?.w || this.world(), r = this.placement?.r || this.rect(w);
    const screen = this.placement?.screen || this.screenMatrix(w, r);
    // An animated parent can move an otherwise fixed image.
    if (!this.placement && this.fixedChain && !s.timelines.length && !s.parallaxOn) this.placement = { w, r, screen };
    const chain = this.fixedChain || this.chain();
    if (this.model.passthrough && chain.length === 1) return;
    const passthrough = !!this.model.passthrough;
    const pair = chain.length > 1 && !this.cachedInput ? this.acquire(this.cacheInput && chain.length === 2) : null;
    let drawing = pair?.[0]; // the first draw lands in A, then they alternate
    let input = this.cachedInput || this.texture;
    let effectInput = null, inTarget = false;
    for (let i = this.cachedInput ? chain.length - 1 : 0; i < chain.length; i++) {
      const p = chain[i], first = i === 0, last = i === chain.length - 1;
      const target = p.target ? p.fbos?.get(p.target) ?? s.namedTarget(p.target) : null;
      const toScene = last && !target;
      const dest = target || (toScene ? s.sceneTarget : drawing);
      let mvp;
      if (p === this.skin && toScene) {
        const cx = (r.x0 + r.x1) / 2, cy = (r.y0 + r.y1) / 2;
        mvp = M.mul(M.mul(screen, M.translate(cx, cy)), [w.scale[0], 0, 0, 0, 0, -w.scale[1], 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
      } else if (toScene) {
        mvp = screen;
        if (first) s.quad(r.x0, r.y0, r.x1, r.y1, this.uvMax[0], this.uvMax[1]);
        else s.quad(r.x0, r.y0, r.x1, r.y1);
      } else if (first) {
        if (passthrough) {
          mvp = screen;
          if (this.fullscreen) s.quad(-1, -1, 1, 1); else s.quad(r.x0, r.y0, r.x1, r.y1);
        } else {
          mvp = this.ortho;
          s.quad(0, 0, this.w, this.h, this.uvMax[0], this.uvMax[1]);
        }
      } else {
        mvp = s.identity;
        s.quad(-1, -1, 1, 1);
      }
      const blend = chain.length === 1 ? this.blending : toScene ? this.blending : "normal";
      gl.colorMask(true, true, true, !toScene);
      const geometry = p === this.skin ? this.puppet : null;
      if (last && this.cacheInput) this.cachedInput = input;
      s.drawPass(p, dest, input, inTarget ? effectInput : null, { mvp, blend, layer: this, geometry });
      if (target) {
        if (!inTarget) { effectInput = input; inTarget = true; }
        input = dest;
      } else {
        input = dest;
        inTarget = false; effectInput = null;
        if (pair) drawing = drawing === pair[0] ? pair[1] : pair[0];
      }
    }
    gl.colorMask(true, true, true, true);
    if (pair) this.release(pair);
  }
}

class GroupLayer extends Layer {
  async init() {}
}

// A light adds nothing of its own to the picture; lit layers read it from the scene's list.
class LightLayer extends Layer {
  async init() { this.scene.lights.push(this); }
}

WE.LayerBase = Layer;
WE.ImageLayerBase = ImageLayer;

// ---------- the scene ----------

WE.Scene = class {
  constructor(canvas, opts) {
    this.canvas = canvas;
    this.opts = opts;
    this.warnings = [];
    this.warn = (m) => { this.warnings.push(m); opts.log?.(m); };
    const warned = new Set();
    this.warnOnce = (m) => { if (!warned.has(m)) { warned.add(m); this.warn(m); } };
    this.assets = new Assets(opts.base, opts.stock, opts.signal);
    this.layers = [];
    this.lightSpots = new Float32Array(32);
    this.lightColors = new Float32Array(32);
    this.byId = new Map();
    this.order = [];
    this.targets = new Map();
    this.pool = new Map();
    this.textures = new Map();
    this.programs = new Map();
    this.videos = [];
    this.sounds = [];
    this.identity = M.identity();
    this.time = 0; this.dt = 0; this.daytime = 0;
    this.pointer = [0.5, 0.5]; this.pointerLast = [0.5, 0.5]; this.pointerTarget = [0.5, 0.5];
    this.parallax = [0, 0];
    for (const n of [16, 32, 64]) for (const c of ["L", "R"]) this[`audio${n}${c}`] = new Float32Array(n);
    this.timelines = [];
    this.lights = [];
    this.paused = false;
    this.running = false;
    this.still = false;
    this.fps = 30;
  }

  async load() {
    const a = this.assets, gl = this.canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: !!this.opts.keepBuffer, powerPreference: "low-power" });
    if (!gl) throw new Error("WebGL2 isn't available");
    this.gl = gl;
    this.ext = {
      s3tc: gl.getExtension("WEBGL_compressed_texture_s3tc"),
      bptc: gl.getExtension("EXT_texture_compression_bptc"),
      float: gl.getExtension("EXT_color_buffer_float"),
      hfloatLinear: gl.getExtension("OES_texture_float_linear"),
    };
    this.project = (await a.json("project.json")) || {};
    this.userProps = this.project.general?.properties || {};
    for (const [k, v] of Object.entries(this.opts.properties || {})) if (this.userProps[k]) this.userProps[k].value = v;
    const file = this.project.file || "scene.json";
    const data = await a.json(file);
    if (!data) throw new Error(`${file} not found`);
    this.data = data;
    const g = data.general || {};
    this.general = g;
    const proj = g.orthogonalprojection;
    // No orthogonal size at all means the scene was built for the 3D camera.
    this.spatial = proj === null || proj === undefined;
    if (proj && !proj.auto && proj.width) { this.width = proj.width; this.height = proj.height; }
    else {
      // Auto projection: the extent of the images. 3D scenes with a perspective camera land here too.
      let mx = 0, my = 0;
      for (const o of data.objects || []) {
        if (!o.image) continue;
        const or = WE.parseVec(this.value(o.origin) ?? "0 0 0"), sz = WE.parseVec(this.value(o.size) ?? "0 0");
        mx = Math.max(mx, Math.abs(or[0]) + sz[0] / 2); my = Math.max(my, Math.abs(or[1]) + sz[1] / 2);
      }
      this.width = mx ? mx * 2 : 1920; this.height = my ? my * 2 : 1080;
    }
    this.hdr = !!this.value(g.hdr) && !!this.ext.float;
    // No point drawing more pixels than the screen shows. Layers keep their own sizes, so only the
    // final picture gets smaller.
    const [sw, sh] = this.opts.screen || [this.width, this.height];
    const k = Math.min(1, Math.max(sw / this.width, sh / this.height));
    this.fbWidth = Math.max(1, Math.round(this.width * k));
    this.fbHeight = Math.max(1, Math.round(this.height * k));
    this.canvas.width = this.fbWidth;
    this.canvas.height = this.fbHeight;
    this.clearColor = WE.parseVec(this.value(g.clearcolor) ?? "0 0 0");
    this.clearEnabled = this.value(g.clearenabled) !== false;
    this.ambient = WE.parseVec(this.value(g.ambientcolor) ?? "0.3 0.3 0.3");
    this.skylight = WE.parseVec(this.value(g.skylightcolor) ?? "0 0 0");
    this.parallaxOn = !!this.value(g.cameraparallax);
    this.parallaxAmount = +(this.value(g.cameraparallaxamount) ?? 0);
    this.parallaxDelay = +(this.value(g.cameraparallaxdelay) ?? 0.1);
    this.parallaxInfluence = +(this.value(g.cameraparallaxmouseinfluence) ?? 0.5);
    const zoom = +(this.value(g.zoom) ?? 1) || 1;
    this.projection = M.ortho(-this.width / 2 / zoom, this.width / 2 / zoom, -this.height / 2 / zoom, this.height / 2 / zoom);
    // The camera that frames the scene exactly at depth 0, from 1000 units back. Rows run downwards
    // here too, so y keeps its sign.
    const f = 2000 / this.height * zoom, near = +(this.value(g.nearz) ?? 0.01) || 0.01, far = +(this.value(g.farz) ?? 10000) || 10000;
    const za = (far + near) / (near - far), zb = (2 * far * near) / (near - far);
    this.perspectiveCamera = [f * this.height / this.width, 0, 0, 0, 0, f, 0, 0, 0, 0, za, -1, 0, 0, zb - za * 1000, 1000];
    if (this.spatial) {
      // A scene made in 3D has a real camera. Layers are laid out with y running down from the middle
      // of the picture, so that's undone first, and rows run down at the end.
      const cam = data.camera || {}, eye = WE.parseVec(cam.eye ?? "0 0 1"), center = WE.parseVec(cam.center ?? "0 0 0"), up = WE.parseVec(cam.up ?? "0 1 0");
      const fov = (+(this.value(g.perspectiveoverridefov) ?? 0) || +(this.value(g.fov) ?? 50)) * Math.PI / 180;
      const unlay = [1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, this.width / 2, this.height / 2, 0, 1];
      const view = M.mul(M.lookAt(eye, center, up), M.mul(M.translate(-this.width / 2, -this.height / 2), M.mul(M.scale(1, 1, 1), M.mul(M.translate(this.width / 2, this.height / 2), unlay))));
      this.perspectiveCamera = M.mul(M.scale(1, -1, 1), M.mul(M.perspective(fov, this.width / this.height, near, far), view));
    }

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    this.quadVao = gl.createVertexArray();
    this.quadBuf = gl.createBuffer();
    gl.bindVertexArray(this.quadVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuf);
    gl.bufferData(gl.ARRAY_BUFFER, 20 * 6, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 20, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 20, 12);
    this.quadData = new Float32Array(30);

    this.sceneTarget = new Target(gl, this.fbWidth, this.fbHeight, this.hdr);
    // Models are depth tested; the buffer is cheap and every frame clears it.
    this.depthBuffer = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, this.depthBuffer);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, this.fbWidth, this.fbHeight);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneTarget.fb);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, this.depthBuffer);
    this.white = solidTexture(gl, [255, 255, 255, 255]);
    this.black = solidTexture(gl, [0, 0, 0, 0]);
    this.normal = solidTexture(gl, [128, 128, 255, 255]);
    this.cover = solidTexture(gl, [0, 0, 0, 255]);
    this.coverBefore = solidTexture(gl, [0, 0, 0, 255]);

    const objs = data.objects || [];
    const made = await Promise.all(objs.map((o) => this.makeLayer(o)));
    if (this.destroyed) return this;
    made.forEach((l, i) => { if (l) { this.layers.push(l); this.byId.set(objs[i].id, l); } });
    for (const l of this.layers) if (l.data.parent != null) l.parent = this.byId.get(l.data.parent) || null;
    this.buildOrder(objs);
    this.lightSpots = new Float32Array(32);
    this.lightColors = new Float32Array(32);
    this.lights.slice(0, 8).forEach((l, i) => {
      const w = l.world(), k = +(this.value(l.data.intensity) ?? 1), radius = +(this.value(l.data.radius) ?? 500);
      this.lightSpots.set([w.origin[0] - this.width / 2, this.height / 2 - w.origin[1], w.origin[2] || 0, radius], i * 4);
      this.lightColors.set([l.color[0] * k, l.color[1] * k, l.color[2] * k, 1], i * 4);
    });
    this.lights.length = Math.min(8, this.lights.length);
    await this.setupBloom();
    if (this.destroyed) return this;
    await WE.startScripts?.(this);
    if (!this.layers.some((l) => l.base || l.draws)) throw new Error("nothing in this scene could be drawn");
    await this.planInputs();
    this.planFrames();
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return this;
  }

  async planInputs() {
    const scripts = this.scripts || [];
    let programs;
    // A timeline may enable a particular layer or effect later. Unrelated animation
    // leaves permanently hidden shaders and their input streams asleep.
    if (!scripts.length) {
      const animated = new Set(this.timelines.map((t) => t.out));
      const passes = [];
      const textures = new Set();
      for (const l of this.order) {
        if (!l.shown(animated)) continue;
        if (l.base) passes.push(...l.chain(animated));
        if (l.pass) { passes.push(l.pass); textures.add(l.tex); }
        for (const part of l.parts || []) {
          passes.push(part.pass);
          textures.add(part.tex);
        }
      }
      programs = passes.map((p) => p.program);
      for (const p of passes) for (const slot of p.slots) textures.add(slot.ref);
      this.wantsMedia = textures.has(this.cover) || textures.has(this.coverBefore);
      this.videos = this.videos.filter((texture) => {
        if (textures.has(texture)) return true;
        releaseVideo(texture.video);
        return false;
      });
    } else {
      // Failed shader promises stay in the cache so we only try compiling them once.
      const built = await Promise.allSettled(this.programs.values());
      programs = built.filter((p) => p.status === "fulfilled").map((p) => p.value);
      this.wantsMedia = [...this.textures.keys()].some((n) => n.startsWith("$media"))
        || scripts.some((s) => /\bmedia\w*Changed\b/.test(s.source));
    }
    this.wantsAudio = scripts.some((s) => s.source.includes("registerAudioBuffers"))
      || programs.some((p) => Object.keys(p.uniforms).some((u) => u.startsWith("g_AudioSpectrum")));
    this.wantsPointer = this.parallaxOn || scripts.length > 0
      || programs.some((p) => "g_PointerPosition" in p.uniforms || "g_PointerPositionLast" in p.uniforms);
    for (const layer of this.layers) {
      for (const part of layer.parts || []) {
        for (const control of part.sys.controls.values()) if (control.follow) this.wantsPointer = true;
      }
    }
  }

  planFrames() {
    // A script can edit any layer, toggle effects or add new ones at any time.
    if (this.scripts?.length) return;
    const animated = new Set(this.timelines.map((t) => t.owner));
    const partial = new Set(), candidates = [];
    this.still = !animated.size && !this.videos.length && !this.parallaxOn && !this.wantsAudio && !this.wantsMedia;
    for (const l of this.order) {
      if (l.draws || l.skin) this.still = false; // particles, models and puppets
      if (!l.base) continue;
      // A partial write can leave pixels from the previous borrower. Preserve the pool's
      // order for every layer of that size, including effects that a timeline can enable.
      if (animated.has(l)) {
        if (l.effects.length || l.skin || l.colorBlend) {
          if (l.textValue) return; // animated text can move between pool sizes
          partial.add(poolKey(l.w, l.h));
        }
        continue;
      }
      if (!this.timelines.length && !l.shown()) continue;
      const chain = l.fixedChain ??= l.chain();
      if (chain.some((p) => p.changes)) this.still = false;
      if (chain.length < 2) continue;
      const offscreen = chain.slice(0, -1);
      const fills = offscreen.every((p, i) => p.program.quadPosition === "projected" || (i > 0 && p.program.quadPosition === "clip"));
      if (!fills || l.model.passthrough || l.skin) {
        partial.add(poolKey(l.w, l.h));
        this.still = false;
      } else if (!chain.at(-1).target && !offscreen.some((p) => p.changes)) {
        candidates.push(l);
      }
    }
    // Composites can expose either scratch buffer to other layers, even for writing.
    if (this.still || this.usesComposites) return;
    let remaining = MAX_CACHED_BYTES;
    for (const l of candidates) {
      // A normal image's offscreen passes use layer-local coordinates. Keep their last
      // result in place and still run the final pass with the live camera and blending.
      if (partial.has(poolKey(l.w, l.h))) continue;
      const bytes = Math.max(1, Math.round(l.w)) * Math.max(1, Math.round(l.h)) * (this.hdr ? 8 : 4);
      if (bytes > 0 && bytes <= remaining) {
        l.cacheInput = true;
        remaining -= bytes;
      }
    }
  }

  // A layer a script makes while the scene runs. It goes on top; until it has loaded it isn't drawn.
  // A script that keeps making layers stops getting them at MAX_SCRIPT_LAYERS.
  async addLayer(o) {
    if ((this.scriptLayers = (this.scriptLayers || 0) + 1) > MAX_SCRIPT_LAYERS) {
      this.warnOnce(`scripts: more than ${MAX_SCRIPT_LAYERS} layers created; ignoring the rest`);
      return;
    }
    const layer = await this.makeLayer(o);
    if (!layer || this.removed?.has(o.id)) return;
    if (o.parent != null) layer.parent = this.byId.get(o.parent) || null;
    this.layers.push(layer);
    this.byId.set(o.id, layer);
    this.order.push(layer);
  }

  removeLayer(id) {
    (this.removed ||= new Set()).add(id);
    const l = this.byId.get(id);
    if (!l) return;
    this.byId.delete(id);
    this.layers = this.layers.filter((x) => x !== l);
    this.order = this.order.filter((x) => x !== l);
    try { l.dispose(); } catch (e) { this.warnOnce(`remove "${l.name}": ${e.message}`); }
  }

  buildOrder(objs) {
    const seen = new Set();
    const add = (o) => {
      if (seen.has(o.id)) return;
      seen.add(o.id);
      for (const d of o.dependencies || []) if (d !== o.id) { const x = objs.find((p) => p.id === d); if (x) add(x); }
      const l = this.byId.get(o.id);
      if (l) this.order.push(l);
    };
    objs.forEach(add);
  }

  async makeLayer(o) {
    try {
      let layer;
      if (o.image || (o.shape && o.effects?.length)) layer = new ImageLayer(this, o);
      else if (o.text && WE.TextLayer) layer = new WE.TextLayer(this, o);
      else if (o.particle && WE.ParticleLayer) layer = new WE.ParticleLayer(this, o);
      else if (o.sound && WE.SoundLayer) layer = new WE.SoundLayer(this, o);
      else if (o.light) layer = new LightLayer(this, o);
      else if (o.model && WE.ModelLayer) layer = new WE.ModelLayer(this, o);
      else layer = new GroupLayer(this, o);
      await layer.init();
      return layer;
    } catch (e) {
      this.warn(`object "${o.name}": ${e.message}`);
      // Children still need their parent's transform.
      return new GroupLayer(this, o);
    }
  }

  // ---------- property values ----------

  // A scene.json value without its wrapping: { value, user, script, animation } or a plain value.
  value(v) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      if (v.user != null) {
        const name = typeof v.user === "string" ? v.user : v.user.name;
        const p = this.userProps[name];
        if (p && p.value !== undefined) {
          if (typeof v.user === "object" && v.user.condition !== undefined) return String(p.value) === String(v.user.condition);
          return p.value;
        }
      }
      return "value" in v ? v.value : undefined;
    }
    return v;
  }
  // Numbers-and-vectors value that keeps updating when it's animated or scripted.
  prop(owner, key, v, def) {
    const val = this.value(v);
    const out = val === undefined || val === null ? def.slice() : WE.parseVec(val);
    if (v && typeof v === "object" && !Array.isArray(v)) this.drive(owner, key, v, out);
    return out;
  }
  bool(owner, key, v, def) {
    const val = this.value(v);
    const out = [val === undefined || val === null ? def : !!val];
    if (v && typeof v === "object") this.drive(owner, key, v, out);
    return out;
  }
  drive(owner, key, v, out) {
    let timeline = null;
    if (v.animation) {
      const o = v.animation.options || {};
      timeline = { id: this.timelines.length, anim: v.animation, out, owner, key, name: o.name || "", fps: o.fps || 30, length: o.length || 1, clock: 0, rate: 1, playing: !o.startpaused };
      this.timelines.push(timeline);
    }
    if (v.script && WE.addScript) WE.addScript(this, owner, key, v, out, timeline);
  }

  // ---------- resources ----------

  async texture(name) {
    if (this.textures.has(name)) return this.textures.get(name);
    const p = (async () => {
      if (name.startsWith("_rt_") || name.startsWith("_alias_")) return { rt: name };
      // Album covers, filled in as tracks change.
      if (name === "$mediaThumbnail") return this.cover;
      if (name === "$mediaPreviousThumbnail") return this.coverBefore;
      if (name.startsWith("$")) return this.black;
      const path = name.endsWith(".tex") ? name : `materials/${name}.tex`;
      const bytes = await this.assets.bytes(path);
      if (this.destroyed || this.opts.signal?.aborted) return this.white;
      if (!bytes) { this.warn(`texture ${name} not found`); return this.white; }
      try {
        return await uploadTex(this, WE.parseTex(bytes), name);
      } catch (e) {
        this.warn(`texture ${name}: ${e.message}`);
        return this.white;
      }
    })();
    this.textures.set(name, p);
    return p;
  }

  borrow(w, h) {
    const key = poolKey(w, h);
    return this.pool.get(key)?.pop() || Object.assign(new Target(this.gl, w, h, this.hdr), { key });
  }
  giveBack(t) {
    if (!this.pool.has(t.key)) this.pool.set(t.key, []);
    this.pool.get(t.key).push(t);
  }

  namedTarget(name) {
    const composite = name.match(/^_rt_imageLayerComposite_(-?\d+)_([ab])$/);
    if (composite) {
      const l = this.byId.get(+composite[1]);
      if (l?.acquire) {
        l.kept = true;
        const [a, b] = l.acquire();
        return composite[2] === "a" ? a : b;
      }
    }
    if (this.targets.has(name)) return this.targets.get(name);
    // Render targets scenes refer to by name without an effect declaring them.
    const m = name.match(/_rt_(Full|Half|Quarter|Eighth)/i);
    const div = m ? { full: 1, half: 2, quarter: 4, eighth: 8 }[m[1].toLowerCase()] : 1;
    const t = new Target(this.gl, this.width / div, this.height / div, this.hdr);
    this.targets.set(name, t);
    return t;
  }

  async program(source, combos) {
    const key = source.name + JSON.stringify(Object.entries(combos).sort());
    // A failure is kept too, so a shader that doesn't compile isn't compiled again for every pass.
    if (!this.programs.has(key)) {
      let p;
      try { p = Promise.resolve(WE.buildProgram(this.gl, source, combos)); } catch (e) { p = Promise.reject(e); }
      p.catch(() => {});
      this.programs.set(key, p);
    }
    return this.programs.get(key);
  }

  // Builds a runnable pass from a material pass and whatever an effect overrides on it.
  async makePass(layer, mat, override, binds, target, tex0, fbos) {
    const a = this.assets;
    const shader = override?.shader || mat.shader;
    const source = await WE.loadShaderSource(a, shader);
    const names = {};
    const meta = source.meta.uniforms;
    for (const u of Object.values(meta)) {
      const slot = u.name.match(/^g_Texture(\d+)$/);
      if (slot && typeof u.meta.default === "string" && u.meta.default) names[+slot[1]] = u.meta.default;
    }
    const given = {};
    const take = (list) => (list || []).forEach((t, i) => {
      const n = t && typeof t === "object" ? t.name : t;
      if (n) { names[i] = n; given[i] = true; }
    });
    take(mat.textures); take(mat.usertextures); take(override?.textures); take(override?.usertextures);
    const textures = {};
    const combos = { ...(mat.combos || {}), ...(override?.combos || {}) };
    await Promise.all(Object.entries(names).map(async ([i, n]) => { textures[i] = await this.texture(n); }));
    if (tex0 && tex0 !== true) textures[0] = tex0;
    const set = {};
    for (const [k, v] of Object.entries(combos)) set[k] = v;
    for (const [i, t] of Object.entries(textures)) {
      if (t.format === WE.TEX_FORMAT.R8 || t.format === WE.TEX_FORMAT.RG8) set[`TEX${i}FORMAT`] = t.format;
    }
    if (tex0?.frames) set.SPRITESHEET = 1;
    const resolved = WE.resolveCombos(source.meta, set, given);
    if (layer.puppet !== undefined || layer.model?.puppet) { /* skinning is switched on by the puppet code */ }
    const program = await this.program(source, resolved);
    // A shader sampling the background can pull pixels in from outside the visible area.
    // Slot zero can also be forwarded to another pass as its previous input.
    for (const [i, t] of Object.entries(textures)) {
      if (readsScene(t.rt) && (i === "0" || program.uniforms[`g_Texture${i}`])) this.needsFullScene = true;
    }
    if (Object.values(binds || {}).some(readsScene)) this.needsFullScene = true;
    const constants = [];
    const lower = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k.toLowerCase(), v]));
    const fromMat = lower(mat.constantshadervalues), fromOv = lower(override?.constantshadervalues);
    for (const u of Object.values(meta)) {
      const key = u.meta.material?.toLowerCase();
      if (!key || !program.uniforms[u.name]) continue;
      const raw = key in fromOv ? fromOv[key] : key in fromMat ? fromMat[key] : u.meta.default;
      if (raw === undefined) continue;
      constants.push({ name: u.name, value: this.prop(layer, null, raw, [0]) });
    }
    return new Pass(layer, { program, shader, blending: mat.blending || "normal", textures, binds: binds || null, target: target || null, constants, fbos });
  }

  // Effects are JSON pointing at materials pointing at shaders, with per-pass overrides in the scene.
  async makeEffect(layer, e) {
    const a = this.assets;
    const root = e.file.match(/^(effects\/[^/]+\/)/);
    if (root && this.opts.stock != null) a.addEffectRoot(this.opts.stock + root[1]);
    const effect = await a.json(e.file);
    if (!effect) throw new Error("not found");
    const fbos = new Map();
    for (const f of effect.fbos || []) {
      const scale = f.scale || 1;
      fbos.set(f.name, new Target(this.gl, layer.w / scale, layer.h / scale, this.hdr));
    }
    const passes = [];
    let ov = 0;
    const overrides = e.passes || [];
    for (const p of effect.passes || []) {
      if (p.command) {
        if (p.command !== "copy") continue;
        const source = await WE.loadShaderSource(a, "commands/copy").catch(() => null);
        const binds = { 0: p.source };
        const mat = { shader: source ? "commands/copy" : "passthrough", blending: "normal" };
        passes.push(await this.makePass(layer, mat, null, binds, p.target, null, fbos));
        continue;
      }
      const mat = await a.json(p.material);
      if (!mat) throw new Error(`material ${p.material} not found`);
      for (const mp of mat.passes) {
        const over = overrides[ov++] || null;
        const binds = {};
        for (const b of p.bind || []) binds[b.index] = b.name;
        passes.push(await this.makePass(layer, mp, over, binds, p.target, null, fbos));
      }
    }
    return passes;
  }

  // ---------- drawing ----------

  // Top-left, bottom-right, with texture v running down the picture as the corners go.
  quad(x0, y0, x1, y1, u1 = 1, v1 = 1) {
    const d = this.quadData, gl = this.gl;
    // This buffer belongs only to quads. Repeated full-screen passes often change just
    // the input texture or uniforms, so leave their six vertices on the GPU.
    if (d[0] === x0 && d[1] === y1 && d[6] === y0 && d[10] === x1 && d[13] === u1 && d[4] === v1) return;
    d[0] = x0; d[1] = y1; d[2] = 0; d[3] = 0; d[4] = v1;
    d[5] = x0; d[6] = y0; d[7] = 0; d[8] = 0; d[9] = 0;
    d[10] = x1; d[11] = y1; d[12] = 0; d[13] = u1; d[14] = v1;
    d[15] = x1; d[16] = y1; d[17] = 0; d[18] = u1; d[19] = v1;
    d[20] = x0; d[21] = y0; d[22] = 0; d[23] = 0; d[24] = 0;
    d[25] = x1; d[26] = y0; d[27] = 0; d[28] = u1; d[29] = 0;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, d);
  }

  // Scene framebuffer contents for shaders that sample what's behind them. Reading the framebuffer
  // being drawn to isn't allowed, so they get a copy.
  sceneCopy() {
    const gl = this.gl;
    if (this.snapshotFrame === this.frame && this.snapshotDraws === this.draws) return this.snapshot;
    this.snapshot ||= new Target(gl, this.fbWidth, this.fbHeight, this.hdr);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.sceneTarget.fb);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.snapshot.fb);
    gl.blitFramebuffer(0, 0, this.fbWidth, this.fbHeight, 0, 0, this.fbWidth, this.fbHeight, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    this.snapshotFrame = this.frame; this.snapshotDraws = this.draws;
    return this.snapshot;
  }

  resolveSlot(p, ref) {
    if (ref?.rt) {
      const name = ref.rt;
      if (readsScene(name)) return this.sceneCopy();
      return p.fbos?.get(name) ?? this.namedTarget(name);
    }
    return ref;
  }

  drawPass(p, dest, input, previous, o) {
    const gl = this.gl, prog = p.program, u = prog.uniforms;
    // Sampling the destination would be a feedback loop, so copies are made before binding it.
    let t0 = null;
    gl.useProgram(prog.prog);
    for (const slot of p.slots) {
      const ref = slot.previous ? previous || input : (slot.useInput && input) || slot.ref;
      slot.texture = null;
      if (!ref) continue;
      // Shader metadata includes defaults from disabled branches. Resolving one of those can
      // copy the entire scene for every particle system, even with refraction switched off.
      if (readsScene(ref.rt) && !slot.sampler) {
        const res = slot.resolution;
        if (res) gl.uniform4f(res.loc, this.fbWidth, this.fbHeight, this.fbWidth, this.fbHeight);
        continue;
      }
      let t = this.resolveSlot(p, ref);
      if (t === dest) t = this.black;
      if (slot.index === 0) t0 = t;
      slot.texture = t;
    }
    if (dest === this.sceneTarget && !o.noCount) this.draws = (this.draws || 0) + 1;

    gl.bindFramebuffer(gl.FRAMEBUFFER, dest.fb);
    gl.viewport(0, 0, dest.width, dest.height);
    applyBlend(gl, o.blend);
    // Each pass starts and ends on unit zero. A sampler's unit belongs to the linked
    // program and stays fixed even when a new texture is bound to it.
    let unit = 0;
    for (const slot of p.slots) {
      const t = slot.texture, sampler = slot.sampler, res = slot.resolution;
      if (!t && !sampler) continue;
      if (unit !== slot.index) { unit = slot.index; gl.activeTexture(gl.TEXTURE0 + unit); }
      gl.bindTexture(gl.TEXTURE_2D, (t || this.white).tex);
      if (sampler && sampler.unit !== unit) {
        gl.uniform1i(sampler.loc, unit);
        if (sampler.type === gl.SAMPLER_2D) sampler.unit = unit;
      }
      if (t && res) gl.uniform4f(res.loc, t.texWidth, t.texHeight, t.width, t.height);
    }
    if (unit !== 0) gl.activeTexture(gl.TEXTURE0);
    const frame = this.frameUniforms;
    prog.sharedKeys ||= Object.keys(frame).filter((k) => u[k]);
    for (const k of prog.sharedKeys) setUniform(gl, u[k], frame[k]);
    const l = o.layer;
    const set = (k, v) => { if (u[k]) setUniform(gl, u[k], v); };
    set("g_ModelViewProjectionMatrix", o.mvp);
    set("g_EffectModelViewProjectionMatrix", o.mvp);
    if (u.g_ModelViewProjectionMatrixInverse) set("g_ModelViewProjectionMatrixInverse", M.invert(o.mvp));
    // The final draw's positions are already in scene space, so all of its transform is the view.
    const toScene = dest === this.sceneTarget;
    set("g_ModelMatrix", toScene ? this.identity : l.ortho || this.identity);
    set("g_EffectModelMatrix", l.ortho || this.identity);
    set("g_ViewProjectionMatrix", toScene ? o.mvp : this.identity);
    set("g_Brightness", l.brightness[0]);
    set("g_UserAlpha", l.alpha[0]);
    set("g_Alpha", l.alpha[0]);
    set("g_Color", l.color);
    set("g_CompositeColor", l.color);
    if (u.g_Color4) set("g_Color4", [l.color[0], l.color[1], l.color[2], l.alpha[0]]);
    this.spriteUniforms(u, t0, l);
    for (const c of p.constants) set(c.name, c.value);
    if (o.set) o.set(set);
    const clip = toScene && this.clip;
    if (clip) gl.enable(gl.SCISSOR_TEST);
    try {
      if (o.geometry) o.geometry.draw(this, p, o);
      else {
        gl.bindVertexArray(this.quadVao);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
      }
    } finally {
      if (clip) gl.disable(gl.SCISSOR_TEST);
    }
  }

  // Animated textures are sheets of frames; shaders get where the current frame sits.
  spriteUniforms(u, t, layer) {
    const gl = this.gl;
    if (!t?.frames?.length) {
      if (u.g_Texture0Rotation) gl.uniform4f(u.g_Texture0Rotation.loc, 1, 0, 0, 1);
      if (u.g_Texture0Translation) gl.uniform2f(u.g_Texture0Translation.loc, 0, 0);
      return;
    }
    let frame = t.frames[0];
    // Scripts can hold a sheet on one frame, a clock's AM/PM for instance.
    if (layer?.heldFrame != null) frame = t.frames[Math.min(t.frames.length - 1, Math.max(0, layer.heldFrame))];
    else {
      t.duration ??= t.frames.reduce((sum, f) => sum + (f.time || 0.0001), 0);
      let at = this.time % t.duration;
      for (const f of t.frames) { at -= f.time || 0.0001; if (at <= 0) { frame = f; break; } }
    }
    const tw = t.texWidth, th = t.texHeight;
    if (t.images?.length > 1 && t.images[frame.image]) { gl.bindTexture(gl.TEXTURE_2D, t.images[frame.image]); }
    if (u.g_Texture0Rotation) gl.uniform4f(u.g_Texture0Rotation.loc, frame.w / tw, frame.wy / th, frame.hx / tw, frame.h / th);
    if (u.g_Texture0Translation) gl.uniform2f(u.g_Texture0Translation.loc, frame.x / tw, frame.y / th);
  }

  async setupBloom() {
    const g = this.general;
    if (!this.value(g.bloom)) return;
    const gl = this.gl;
    const vs = `#version 300 es
in vec3 a_Position; in vec2 a_TexCoord; out vec2 v_uv; void main() { v_uv = a_TexCoord; gl_Position = vec4(a_Position.xy, 0.0, 1.0); }`;
    const make = (fs) => {
      const p = gl.createProgram();
      for (const [ty, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, `#version 300 es
precision highp float; in vec2 v_uv; out vec4 color; uniform sampler2D t; uniform sampler2D t2; uniform vec2 dir; uniform float threshold; uniform float strength; uniform vec3 tint;
${fs}`]]) {
        const s = gl.createShader(ty); gl.shaderSource(s, src); gl.compileShader(s); gl.attachShader(p, s); gl.deleteShader(s);
      }
      gl.bindAttribLocation(p, 0, "a_Position"); gl.bindAttribLocation(p, 1, "a_TexCoord");
      gl.linkProgram(p);
      const loc = {};
      for (const n of ["t", "t2", "dir", "threshold", "strength", "tint"]) loc[n] = gl.getUniformLocation(p, n);
      return { p, loc };
    };
    const w = Math.max(1, this.fbWidth >> 2), h = Math.max(1, this.fbHeight >> 2);
    this.bloom = {
      a: new Target(gl, w, h, this.hdr), b: new Target(gl, w, h, this.hdr), out: new Target(gl, this.fbWidth, this.fbHeight, this.hdr),
      strength: +(this.value(this.hdr ? g.bloomhdrstrength : g.bloomstrength) ?? 2),
      threshold: +(this.value(this.hdr ? g.bloomhdrthreshold : g.bloomthreshold) ?? 0.65),
      tint: WE.parseVec(this.value(g.bloomtint) ?? "1 1 1"),
      bright: make("void main() { vec3 c = texture(t, v_uv).rgb; float l = max(c.r, max(c.g, c.b)); color = vec4(c * smoothstep(threshold, threshold + 0.2, l), 1.0); }"),
      blur: make("void main() { vec4 s = texture(t, v_uv) * 0.227; const float o[4] = float[](1.385, 3.231, 5.077, 7.0); const float w[4] = float[](0.316, 0.07, 0.015, 0.003); for (int i = 0; i < 4; i++) { s += (texture(t, v_uv + dir * o[i]) + texture(t, v_uv - dir * o[i])) * w[i]; } color = s; }"),
      add: make("void main() { color = vec4(texture(t, v_uv).rgb + texture(t2, v_uv).rgb * strength * tint, 1.0); }"),
    };
  }

  applyBloom() {
    const b = this.bloom, gl = this.gl;
    gl.disable(gl.BLEND);
    gl.colorMask(true, true, true, true);
    gl.bindVertexArray(this.quadVao);
    this.quad(-1, -1, 1, 1, 1, 1);
    const pass = (dest, prog, tex, setup) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, dest.fb);
      gl.viewport(0, 0, dest.width, dest.height);
      gl.useProgram(prog.p);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(prog.loc.t, 0);
      setup?.(prog.loc);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    };
    pass(b.a, b.bright, this.sceneTarget.tex, (l) => gl.uniform1f(l.threshold, b.threshold));
    for (let i = 0; i < 2; i++) {
      pass(b.b, b.blur, b.a.tex, (l) => gl.uniform2f(l.dir, 1 / b.a.width, 0));
      pass(b.a, b.blur, b.b.tex, (l) => gl.uniform2f(l.dir, 0, 1 / b.a.height));
    }
    pass(b.out, b.add, this.sceneTarget.tex, (l) => {
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, b.a.tex); gl.activeTexture(gl.TEXTURE0);
      gl.uniform1i(l.t2, 1); gl.uniform1f(l.strength, b.strength * 0.5); gl.uniform3fv(l.tint, b.tint);
    });
    return b.out;
  }

  updateParallax(dt) {
    if (!this.parallaxOn) return;
    const k = Math.min(1, Math.max(0, this.parallaxDelay * dt * 10));
    const tx = (this.pointer[0] - 0.5) * this.parallaxAmount * this.parallaxInfluence;
    const ty = (this.pointer[1] - 0.5) * this.parallaxAmount * this.parallaxInfluence;
    this.parallax[0] += (tx - this.parallax[0]) * k;
    this.parallax[1] += (ty - this.parallax[1]) * k;
  }

  // CSS cover centers the canvas. Keep its projection and resolution, but skip shading the
  // margins it crops away (often most of a landscape scene on a portrait display).
  setFit(fit, width, height) {
    this.crop = null;
    if (fit === "cover" && width > 0 && height > 0) {
      const scale = Math.min(this.fbWidth / width, this.fbHeight / height);
      // Leave a border for filtering and rounding at the edges of the display.
      const x = Math.max(0, Math.floor((this.fbWidth - width * scale) / 2) - 2);
      const y = Math.max(0, Math.floor((this.fbHeight - height * scale) / 2) - 2);
      if (x || y) this.crop = [x, y, this.fbWidth - 2 * x, this.fbHeight - 2 * y];
    }
    if (this.running && this.paused && this.clip) this.renderAt(this.time, true);
  }

  renderAt(time, full = false) {
    const gl = this.gl;
    this.dt = Math.max(0, time - this.time);
    this.time = time;
    this.frame = (this.frame || 0) + 1;
    const now = new Date();
    this.daytime = (now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds()) / 86400;
    this.pointerLast = this.pointer.slice();
    this.pointer = this.pointerTarget.slice();
    this.updateParallax(this.dt);
    for (const t of this.timelines) {
      if (!t.playing && !t.dirty) continue;
      if (t.playing) t.clock += this.dt * t.rate;
      t.dirty = false;
      const v = WE.sampleAnimation(t.anim, t.clock);
      for (let i = 0; i < v.length; i++) t.out[i] = v[i];
      if (t.anim.options?.mode === "single" && t.clock >= t.length / t.fps) t.playing = false;
    }
    WE.tickScripts?.(this);
    for (const v of this.videos) {
      if (v.video.readyState >= 2 && !v.video.paused) {
        gl.bindTexture(gl.TEXTURE_2D, v.tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, v.video);
      }
    }
    this.frameUniforms = sharedUniforms(this);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneTarget.fb);
    gl.viewport(0, 0, this.fbWidth, this.fbHeight);
    gl.colorMask(true, true, true, true);
    const c = this.clearEnabled ? this.clearColor : [0, 0, 0];
    gl.clearColor(c[0], c[1], c[2], 1);
    gl.depthMask(true);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    this.clip = !full && !this.bloom && !this.needsFullScene && this.crop;
    if (this.clip) gl.scissor(...this.clip);
    this.draws = 0;
    for (const l of this.order) {
      try { l.render(); } catch (e) { this.warn(`render "${l.name}": ${e.message}`); l.render = () => {}; }
    }
    const final = this.bloom ? this.applyBloom() : this.sceneTarget;
    gl.colorMask(true, true, true, true);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, final.fb);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    gl.viewport(0, 0, this.fbWidth, this.fbHeight);
    gl.blitFramebuffer(0, 0, this.fbWidth, this.fbHeight, 0, this.fbHeight, this.fbWidth, 0, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  }

  start() {
    if (this.running) return;
    this.running = true;
    // Frames land on a fixed grid of 1/fps, whatever the display's refresh rate. The clock advances
    // by the real time since the last drawn frame, so skipped display frames still count.
    // While paused nothing is scheduled at all; setPaused(false) starts the frames again.
    let clock = this.time, last = performance.now(), due = 0;
    const tick = (now) => {
      if (!this.running) return;
      if (this.paused) { this.raf = 0; return; }
      this.raf = this.still ? 0 : requestAnimationFrame(tick);
      if (now < due - 2) return;
      const interval = 1000 / this.fps;
      due = now - due > interval ? now + interval : due + interval;
      clock += Math.min(0.25, (now - last) / 1000) * (this.speed || 1);
      last = now;
      // How long drawing takes, which the player reports as the wallpaper's cost.
      const t0 = performance.now();
      // A still scene has no next frame to fill in cropped margins after a fit change.
      this.renderAt(clock, this.still);
      const st = (this.stats ||= { frames: 0, ms: 0 });
      st.frames++;
      st.ms += performance.now() - t0;
    };
    this.resumeFrames = () => {
      if (!this.running || this.raf || (this.still && this.frame)) return;
      last = performance.now();
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  // The first reading isn't movement: cursor effects draw a stroke from the last position to this
  // one, and that would cross the screen.
  setPointer(x, y, down = false) {
    this.pointerTarget = [x, y];
    this.pointerDown = down;
    if (!this.pointerSeen) {
      this.pointerSeen = true;
      this.pointer = [x, y];
      this.pointerLast = [x, y];
    }
  }

  // A JPEG of the current frame. The canvas only holds a frame right after drawing one.
  frameDataUrl() {
    this.renderAt(this.time, true);
    return this.canvas.toDataURL("image/jpeg", 0.9);
  }

  // Levels arrive as 64 bands left then 64 right; shaders also take 32 and 16.
  setSpectrum(levels) {
    const half = levels.length / 2;
    const fold = (out, from, n) => {
      const k = half / n;
      for (let i = 0; i < n; i++) {
        let sum = 0;
        for (let j = 0; j < k; j++) sum += levels[from + i * k + j];
        out[i] = sum / k;
      }
    };
    fold(this.audio64L, 0, 64); fold(this.audio64R, half, 64);
    fold(this.audio32L, 0, 32); fold(this.audio32R, half, 32);
    fold(this.audio16L, 0, 16); fold(this.audio16R, half, 16);
  }

  // What's playing, or null. Scripts hear about changes and covers go into their textures.
  async setMedia(now) {
    const was = this.media, on = !!now;
    const send = (kind, event) => this.worker?.postMessage({ type: "media", kind, event });
    this.media = now;
    if (on !== !!was) send("mediaStatusChanged", { enabled: on });
    if (!now) { if (was) send("mediaPlaybackChanged", { state: 0 }); return; }
    if (now.title !== was?.title || now.artist !== was?.artist) send("mediaPropertiesChanged", { title: now.title, artist: now.artist, albumTitle: now.album, albumArtist: now.artist, subTitle: "", genres: "" });
    if (now.playing !== was?.playing) send("mediaPlaybackChanged", { state: now.playing ? 1 : 2 });
    if (!now.cover) return;
    try {
      const bmp = await createImageBitmap(await (await fetch(now.cover, { signal: this.opts.signal })).blob());
      if (this.destroyed || this.media !== now || this.opts.signal?.aborted) { bmp.close(); return; }
      const gl = this.gl;
      [this.cover.tex, this.coverBefore.tex] = [this.coverBefore.tex, this.cover.tex];
      gl.bindTexture(gl.TEXTURE_2D, this.cover.tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, bmp);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      this.cover.width = this.cover.texWidth = bmp.width;
      this.cover.height = this.cover.texHeight = bmp.height;
      const c = new OffscreenCanvas(1, 1).getContext("2d");
      c.drawImage(bmp, 0, 0, 1, 1);
      const [r, g, b] = c.getImageData(0, 0, 1, 1).data;
      const main = [r / 255, g / 255, b / 255], light = (r * 0.3 + g * 0.59 + b * 0.11) / 255 > 0.5;
      bmp.close();
      this.coverTrack = now.track;
      send("mediaThumbnailChanged", { hasThumbnail: true, primaryColor: main, secondaryColor: main, tertiaryColor: main, textColor: light ? [0, 0, 0] : [1, 1, 1], highContrastColor: light ? [0, 0, 0] : [1, 1, 1] });
    } catch (e) { this.warnOnce(`album cover: ${e.message}`); }
  }

  setAudio(muted, volume) {
    for (const s of this.sounds) s.setMaster(muted ? 0 : volume);
  }

  setPaused(p) {
    this.paused = p;
    if (!p) this.resumeFrames?.();
    for (const v of this.videos) p ? v.video.pause() : v.video.play().catch(() => {});
    for (const s of this.sounds) s.setPaused?.(p);
  }

  destroy() {
    // The context loss below is on purpose; the player must not try to rebuild after it.
    this.destroyed = true;
    this.running = false;
    cancelAnimationFrame(this.raf);
    for (const v of this.videos) releaseVideo(v.video);
    for (const s of this.sounds) s.stop?.();
    WE.stopScripts?.(this);
    for (const face of this.fontFaces?.values() ?? []) face.then((f) => f && document.fonts.delete(f));
    this.gl?.getExtension("WEBGL_lose_context")?.loseContext();
  }
};

function releaseVideo(video) {
  video.pause();
  URL.revokeObjectURL(video.src);
  video.removeAttribute("src");
  video.load();
}
