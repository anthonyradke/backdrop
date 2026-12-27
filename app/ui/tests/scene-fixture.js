"use strict";
const { load, SCENE } = require("./load.js");

// Enough WebGL2 for load(): constants are distinct numbers, shaders compile unless their source
// says BROKEN, and a program reports the uniforms its shaders declare.
function fakeGl() {
  const consts = new Map();
  const fns = {
    createShader: () => ({ src: "" }),
    shaderSource: (s, src) => { s.src = src; },
    getShaderParameter: (s) => !s.src.includes("BROKEN"),
    getShaderInfoLog: () => "ERROR: 0:1: broken on purpose",
    createProgram: () => ({ uniforms: [] }),
    attachShader: (p, s) => {
      const types = { float: gl.FLOAT, vec2: gl.FLOAT_VEC2, vec3: gl.FLOAT_VEC3, vec4: gl.FLOAT_VEC4, mat4: gl.FLOAT_MAT4, sampler2D: gl.SAMPLER_2D };
      for (const m of s.src.matchAll(/\buniform\s+(\w+)\s+(\w+)(?:\[(\d+)\])?/g)) {
        p.uniforms.push({ name: m[2], size: +(m[3] || 1), type: types[m[1]] });
      }
    },
    getProgramParameter: (p, k) => (k === gl.ACTIVE_UNIFORMS ? p.uniforms.length : k === gl.ACTIVE_ATTRIBUTES ? 0 : true),
    getActiveUniform: (p, i) => p.uniforms[i],
    getUniformLocation: (_, name) => ({ name }),
    getExtension: () => ({}),
    getParameter: () => 4096,
    checkFramebufferStatus: () => gl.FRAMEBUFFER_COMPLETE,
  };
  const gl = new Proxy(fns, {
    get(t, k) {
      if (k in t) return t[k];
      if (typeof k === "string" && /^[A-Z][A-Z0-9_]*$/.test(k)) {
        if (!consts.has(k)) consts.set(k, 0x1000 + consts.size);
        return consts.get(k);
      }
      return () => ({});
    },
  });
  return gl;
}

const VERT = "attribute vec3 a_Position;\nuniform mat4 g_ModelViewProjectionMatrix;\nvoid main() { gl_Position = mul(vec4(a_Position, 1.0), g_ModelViewProjectionMatrix); }\n";
const frag = (body) => `${body}\nvoid main() { gl_FragColor = vec4(1.0, 1.0, 1.0, 1.0); }\n`;

// A scene with one flat layer per shader name. `shaders` maps a name to its fragment source.
function files(shaders) {
  const names = Object.keys(shaders);
  const f = {
    "project.json": { file: "scene.json", type: "scene" },
    "scene.json": {
      general: { orthogonalprojection: { width: 64, height: 32 } },
      objects: names.map((n, i) => ({ id: i + 1, name: n, image: `models/${n}.json`, origin: "32 16 0", size: "64 32" })),
    },
  };
  for (const n of names) {
    f[`models/${n}.json`] = { material: `materials/${n}.json` };
    f[`materials/${n}.json`] = { passes: [{ shader: n }] };
    f[`shaders/${n}.vert`] = VERT;
    f[`shaders/${n}.frag`] = shaders[n];
  }
  return f;
}

async function loadScene(shaders, configure, extra = {}) {
  const f = files(shaders);
  const fetch = async (url) => {
    const path = decodeURIComponent(url.replace(/^scene:\/\//, ""));
    if (!(path in f)) return { ok: false };
    const body = typeof f[path] === "string" ? f[path] : JSON.stringify(f[path]);
    const bytes = new TextEncoder().encode(body);
    return { ok: true, arrayBuffer: async () => bytes.buffer };
  };
  const gl = fakeGl();
  const canvas = { getContext: () => gl, addEventListener() {}, width: 0, height: 0 };
  const { WE } = load(SCENE, { fetch, ...extra });
  configure?.(f, f["scene.json"], WE);
  const warnings = [];
  const scene = new WE.Scene(canvas, { base: "scene://", log: (m) => warnings.push(m), screen: [64, 32] });
  await scene.load();
  return { scene, warnings };
}

module.exports = { loadScene, files, frag, VERT, fakeGl };
