"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { load, SCENE } = require("./load.js");

function particles(extra) {
  return vm.runInContext("({ System, Sprites, WE })", load(SCENE, extra));
}

test("a saturated emitter drops excess work but keeps its fractional clock", () => {
  const { System } = particles();
  const sys = new System({}, { maxcount: 1e12, emitter: [{ rate: 50000.25, instantaneous: 1e12 }] }, {}, 1);
  const inst = sys.newInstance(null);
  assert.equal(sys.maxEach, 50000);
  inst.live.length = sys.maxEach;
  let calls = 0;
  sys.spawn = () => { calls++; inst.live.push({}); };
  sys.emit(inst, 1);
  assert.equal(calls, 0);
  const em = inst.emitters[0];
  assert.equal(em.spent, true);
  assert.equal(em.acc, 0.25);
  inst.live.length -= 2;
  em.rate = 0.75;
  sys.emit(inst, 1);
  assert.equal(calls, 1);
  assert.equal(em.acc, 0);
});

test("a child searches occupied slots once per parent burst and reuses empty slots in order", () => {
  const { System } = particles();
  const sys = new System({}, {}, {}, 2000);
  let probes = 0;
  for (let i = 0; i < sys.maxInstances; i++) {
    const inst = sys.newInstance(null);
    let dead = false;
    Object.defineProperty(inst, "dead", {
      get() { probes++; return dead; },
      set(v) { dead = v; },
    });
  }
  sys.step(0);
  probes = 0;
  for (let i = 0; i < 10000; i++) assert.equal(sys.newInstance(null), null);
  assert.ok(probes <= sys.maxInstances, `${probes} occupied slots inspected`);
  const [draining, first, , second] = sys.instances;
  sys.spawn(draining);
  draining.dead = first.dead = second.dead = true;
  sys.step(0.5);
  const parent = { pos: [5, 6, 7] };
  assert.equal(sys.newInstance(parent), first);
  parent.pos[0] = 8;
  assert.deepEqual([...first.at], [5, 6, 7]);
  assert.equal(sys.newInstance(null), second);
  assert.equal(sys.newInstance(null), null);
  first.parent = null;
  sys.step(0.5);
  assert.equal(sys.newInstance(null), draining);
  assert.equal(sys.instances.length, 2000);
});

test("cursor and mirrored bounds share one world transform per step and refresh even at dt zero", () => {
  const { System } = particles();
  const scene = { width: 200, height: 100, pointer: [0.5, 0.25], dt: 0.125 };
  const transform = { origin: [20, 5, 0], scale: [-2, 0.5, 1] };
  let calls = 0;
  const layer = { scene, world() { calls++; return transform; } };
  const sys = new System(layer, {
    controlpoint: [{ flags: 1 }, { id: 1, offset: "2 3 4" }],
    operator: [{ name: "vortex" }, { name: "controlpointattract" }, { name: "collisionbounds" }],
  }, {}, 1);
  const inst = sys.newInstance(null);
  for (let i = 0; i < 100; i++) sys.spawn(inst);
  const p = inst.live[0];
  p.pos = [50, -30, 0]; p.vel = [10, -40, 0];
  sys.step(0);
  assert.equal(calls, 1);
  assert.deepEqual([...sys.point(0)], [80, 70, 0]);
  assert.deepEqual([...sys.point(1)], [2, 3, 4]);
  assert.deepEqual([...sys.pointVelocity(0)], [0, 0, 0]);
  assert.deepEqual(p.pos, [10, -10, 0]);
  assert.deepEqual(p.vel, [-5, 20, 0]);
  scene.pointer = [0.75, 0.5];
  transform.origin[0] = 60;
  transform.scale = [2, -0.5, 1];
  p.pos = [-50, 30, 0];
  sys.step(0);
  assert.equal(calls, 2);
  assert.deepEqual([...sys.pointVelocity(0)], [80, -200, 0]);
  assert.deepEqual([...sys.pointVelocity(0)], [0, 0, 0]);
  assert.deepEqual(p.pos, [-30, 10, 0]);
  assert.deepEqual(p.vel, [2.5, -10, 0]);
});

test("flocking rejects distant samples cheaply and still checks the circular boundary", () => {
  let distances = 0;
  const math = Object.create(Math);
  math.hypot = (...v) => { distances++; return Math.hypot(...v); };
  const { System } = particles({ Math: math });
  const sys = new System({}, { operator: [{ name: "boids", neighborthreshold: 5 }] }, {}, 1);
  const p = { pos: [0, 0], vel: [1, 2] };
  const bird = (x, y) => ({ pos: [x, y], vel: [3, 6] });
  sys.current = [p, bird(3, 4), bird(4, 4), bird(-6, 0), bird(0, 6), bird(0, 0)];
  sys.ops[0](p, 1);
  assert.equal(distances, 3);
  assert.deepEqual(p.vel, [1 + (3 * 5 * 0.02 + 2 * 5 * 0.1 - 3), 2 + (4 * 5 * 0.02 + 4 * 5 * 0.1 - 4)]);
});

test("masked turbulence and scalar noise only evaluate the components they use", () => {
  let trig = 0;
  const math = Object.create(Math);
  math.random = () => 0.5;
  for (const fn of ["sin", "cos"]) math[fn] = (x) => { trig++; return Math[fn](x); };
  const { System } = particles({ Math: math });
  const sys = new System({}, {
    operator: [
      { name: "turbulence", scale: 1, timescale: 2, speedmin: 8, speedmax: 8, mask: "1 0 -1" },
      { name: "remapvalue", output: "color", transformfunction: "simplexnoise" },
    ],
  }, {}, 1);
  const inst = sys.newInstance(null);
  sys.spawn(inst);
  const p = inst.live[0], color = p.color;
  p.pos = [1, 2, 3];
  sys.step(0.125);
  assert.equal(trig, 9);
  const x = Math.sin(2 * 1.3 + 0.25) + Math.sin(3 * 0.7 + 0.25 * 1.3) + Math.cos(2 * 2.1 - 0.25 * 0.7);
  const z = Math.sin(0.9 - 0.25 * 1.2) + Math.sin(2 * 1.5 + 0.25 * 0.8) + Math.cos(2.3 + 0.25);
  assert.deepEqual([...p.vel], [x, 0, -z]);
  const y = 0.125 * 0.7;
  const noise = (Math.sin(y * 1.3) + Math.sin(20 * 0.7) + Math.cos(y * 2.1) + 3) / 6;
  assert.equal(p.color, color);
  assert.ok(p.color.every((v) => Math.abs(v - noise) < 1e-12));
  assert.deepEqual([...p.color0], [1, 1, 1]);
});

// Read vertices through the actual VAO offsets and stride, including the cases
// where the linker removed one or both of the last two attributes.
function recordingScene() {
  const layout = [], deleted = [];
  const gl = {
    ARRAY_BUFFER: 1, ELEMENT_ARRAY_BUFFER: 2, UNSIGNED_SHORT: 3, UNSIGNED_INT: 4,
    uploads: 0, draws: 0, deleted,
    createVertexArray: () => ({}), createBuffer: () => ({}),
    bindVertexArray(vao) { this.bound = vao; },
    bindBuffer() {}, enableVertexAttribArray() {}, deleteVertexArray() {}, colorMask() {},
    deleteBuffer(buf) { deleted.push(buf); },
    vertexAttribPointer(slot, size, type, norm, stride, offset) {
      layout[slot] = { size, stride: stride / 4, offset: offset / 4 };
    },
    bufferData(target, data) { if (target === this.ELEMENT_ARRAY_BUFFER) this.indices = data; },
    bufferSubData(target, offset, data, start, count) {
      assert.ok(count > 0 && count <= data.length);
      this.uploads++;
      this.data = data.slice(start, start + count);
    },
    drawElements(mode, count, type) {
      this.draws++;
      this.count = count;
      assert.equal(type, this.indices.BYTES_PER_ELEMENT === 2 ? this.UNSIGNED_SHORT : this.UNSIGNED_INT);
    },
    read(slot, vertex = 0) {
      if (!layout[slot]) return null;
      const { size, stride, offset } = layout[slot], start = vertex * stride + offset;
      return [...this.data.slice(start, start + size)];
    },
  };
  return { gl, quadVao: {} };
}

const basic = { a_Position: true, a_TexCoordVec4: true, a_Color: true };
const full = { ...basic, a_TexCoordC2: true, a_TexCoordVec4C1: true };

test("sprite layouts preserve every active input, UV order, indices and the scene VAO", () => {
  const { System, Sprites } = particles();
  const sys = new System({}, { maxcount: 4, sequencemultiplier: 3 }, {}, 1);
  const inst = sys.newInstance(null);
  inst.at = [100, 200, 300];
  sys.spawn(inst); sys.spawn(inst);
  Object.assign(inst.live[1], {
    pos: [1, 2, 3], vel: [7, -8, 9], rot: [4, 5, 6], color: [0.25, 0.5, 1], alpha: 0.75, size: 11, t: 0.5,
  });
  for (const [attrs, rotation, motion] of [
    [basic, false, false], [{ ...basic, a_TexCoordC2: true }, true, false],
    [{ ...basic, a_TexCoordVec4C1: true }, false, true], [full, true, true],
    [{ ...basic, customInput: true }, true, true],
  ]) {
    const scene = recordingScene(), gl = scene.gl;
    new Sprites(scene, sys, attrs).draw(scene);
    assert.equal(gl.data.byteLength, 2 * 4 * (11 + (rotation ? 2 : 0) + (motion ? 4 : 0)) * 4);
    assert.equal(gl.bound, scene.quadVao);
    assert.equal(gl.count, 12);
    assert.deepEqual([...gl.indices.slice(0, 12)], [0, 1, 2, 2, 1, 3, 4, 5, 6, 6, 5, 7]);
    for (let i = 0; i < 4; i++) {
      assert.deepEqual(gl.read(0, i + 4), [101, 202, 303]);
      assert.deepEqual(gl.read(1, i + 4), [i & 1, i >> 1, 6, 11]);
      assert.deepEqual(gl.read(2, i + 4), [0.25, 0.5, 1, 0.75]);
      assert.deepEqual(gl.read(3, i + 4), rotation ? [4, 5] : null);
      assert.deepEqual(gl.read(4, i + 4), motion ? [7, -8, 9, 0.5] : null);
    }
  }
});

test("sprite indices stay below the WebGL2 primitive restart index", () => {
  const { System, Sprites } = particles();
  for (const n of [16383, 16384, 50000]) {
    const scene = recordingScene();
    const sys = new System({}, { maxcount: n }, {}, 1);
    new Sprites(scene, sys, basic);
    const indices = scene.gl.indices;
    assert.equal(indices.BYTES_PER_ELEMENT, n === 16383 ? 2 : 4);
    assert.equal(indices.at(-1), n * 4 - 1);
  }
});

test("unchanged sprites draw again without uploading, and a same-count replacement invalidates the buffer", () => {
  const { System, Sprites } = particles();
  for (const [attrs, mode, reusable] of [[basic, undefined, true], [full, "randomframe", true], [full, undefined, false]]) {
    const scene = recordingScene(), gl = scene.gl;
    const sys = new System({}, {
      animationmode: mode, maxcount: 2, emitter: [{ instantaneous: 1, rate: 2 }],
      initializer: [{ name: "lifetimerandom", min: 0.75 }],
    }, {}, 1);
    sys.type = "static";
    const mesh = new Sprites(scene, sys, attrs);
    sys.step(0.25); mesh.draw(scene);
    sys.step(0.125); mesh.draw(scene);
    assert.equal(gl.draws, 2);
    assert.equal(gl.uploads, reusable ? 1 : 2);
    if (!reusable) assert.equal(gl.read(4)[3], 0.5);
    sys.step(0.375); mesh.draw(scene);
    assert.equal(gl.draws, 3);
    assert.equal(gl.uploads, reusable ? 2 : 3);
    assert.equal(sys.count, 1);
    const p = sys.instances[0].live[0];
    assert.deepEqual(gl.read(0), Array.from(p.pos, Math.fround));
    if (mode) assert.equal(gl.read(4)[3], Math.fround(p.frame));
  }
});

test("a single point uploads nothing and rope links use the midpoint and gap", () => {
  const { System, Sprites } = particles();
  const scene = recordingScene(), gl = scene.gl;
  const sys = new System({}, { maxcount: 2 }, {}, 1), inst = sys.newInstance(null);
  const mesh = new Sprites(scene, sys, full);
  sys.spawn(inst); mesh.drawRope(scene);
  assert.equal(gl.uploads, 0);
  assert.equal(gl.draws, 0);
  sys.spawn(inst);
  inst.at = [3, 4, 5];
  inst.live[0].pos = [1, 2, 3]; inst.live[1].pos = [-1, 4, 9];
  mesh.drawRope(scene);
  assert.equal(gl.count, 6);
  assert.deepEqual(gl.read(0), [3, 7, 11]);
  assert.deepEqual(gl.read(1, 3), [1, 1, 0, 20]);
  assert.deepEqual(gl.read(3), [0, 0]);
  assert.deepEqual(gl.read(4), [-2, 2, 6, 0]);
});

test("trails reuse samples, update the tip between ticks and fade in chronological order after wrapping", () => {
  const { System, Sprites } = particles();
  const scene = recordingScene(), gl = scene.gl;
  const sys = new System({}, { maxcount: 1, renderer: [{ name: "ropetrail", length: 0.375, segments: 3, fadealpha: true }] }, {}, 1);
  const inst = sys.newInstance(null), mesh = new Sprites(scene, sys, full);
  sys.spawn(inst);
  const p = inst.live[0], pos = p.pos;
  for (let i = 1; i <= 4; i++) {
    p.pos[0] = i / 2; sys.step(1 / 16); mesh.drawTrail(scene);
    if (i === 1) assert.equal(gl.uploads, 0);
    if (i === 3) assert.deepEqual(gl.read(4), [1, 0, 0, 0]);
  }
  const samples = new Set(p.history);
  for (let i = 5; i <= 8; i++) { p.pos[0] = i / 2; sys.step(1 / 16); }
  mesh.drawTrail(scene);
  assert.equal(samples.size, 3);
  assert.ok(p.history.every((v) => samples.has(v)));
  assert.equal(gl.count, 12);
  assert.deepEqual(gl.read(0), [3, 0, 0]);
  assert.deepEqual(gl.read(0, 4), [3.75, 0, 0]);
  assert.deepEqual(gl.read(4, 4), [0.5, 0, 0, 0]);
  assert.equal(gl.read(2)[3], Math.fround(1 / 3));
  assert.equal(gl.read(2, 4)[3], Math.fround(2 / 3));
  sys.step(0.5); sys.spawn(inst);
  assert.equal(inst.live[0], p);
  assert.equal(p.pos, pos);
  assert.deepEqual([...p.pos], [0, 0, 0]);
  assert.equal(p.history, null);
});

test("a child tracks its moving parent even when the shader reads no lifetime", () => {
  const { System, Sprites } = particles();
  const scene = recordingScene(), gl = scene.gl;
  const sys = new System({}, { maxcount: 1, emitter: [{ instantaneous: 1, rate: 0, distancemax: 0 }] }, {}, 1);
  sys.type = "eventfollow";
  const parent = { inst: { at: [1, 2, 3] }, pos: [10, 20, 30], age: 0, lifetime: 1 };
  sys.newInstance(parent);
  const mesh = new Sprites(scene, sys, basic);
  sys.step(0.1); mesh.draw(scene);
  assert.deepEqual(gl.read(0), [11, 22, 33]);
  parent.pos[1] += 8;
  sys.step(0.1); mesh.draw(scene);
  assert.deepEqual(gl.read(0), [11, 30, 33]);
  parent.age = 1;
  sys.step(0.1); mesh.draw(scene);
  assert.equal(sys.count, 0);
  assert.equal(gl.draws, 2);
});

test("the particle layer shares its render transform, respects the timestep cap and releases both buffers", async () => {
  const { WE } = particles();
  const scene = recordingScene();
  const files = {
    stars: {
      material: "dust", emitter: [{ rate: 0, instantaneous: 4 }], controlpoint: [{ flags: 1 }],
      operator: [{ name: "controlpointattract" }, { name: "collisionbounds" }],
    },
    dust: { passes: [{ shader: "genericparticle" }] },
  };
  Object.assign(scene, {
    width: 640, height: 480, pointer: [0.5, 0.25], dt: 2, white: { width: 1, height: 1 },
    assets: { json: async (name) => files[name] },
    makePass: async () => ({ program: { attribs: basic } }),
    drawPass(pass, dest, tex, previous, options) { options.geometry.draw(this); },
  });
  let calls = 0;
  const layer = Object.assign(Object.create(WE.ParticleLayer.prototype), {
    scene, data: { particle: "stars" }, visible: [true],
    world() { calls++; return { origin: [10, 20, 0], scale: [1, 1, 1] }; },
    camera: () => WE.M.scale(1, 1, 1),
  });
  await layer.init();
  layer.render();
  assert.equal(calls, 1);
  assert.equal(layer.root.time, 0.1);
  assert.equal(scene.gl.data.byteLength, 4 * 176);
  const { buf, indices } = layer.parts[0].mesh;
  layer.dispose(); layer.dispose();
  assert.equal(scene.gl.deleted.length, 2);
  assert.equal(scene.gl.deleted[0], buf);
  assert.equal(scene.gl.deleted[1], indices);
});
