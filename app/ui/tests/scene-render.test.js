"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadScene, frag, VERT } = require("./scene-fixture.js");

// Drive the actual frame scheduler from a 60 Hz display, including periods with no request.
function display() {
  let frame = 0, pending = null, requests = 0;
  const now = () => frame * 1000 / 60;
  return {
    context: {
      performance: { now },
      requestAnimationFrame: (fn) => { assert.equal(pending, null); pending = fn; return ++requests; },
      cancelAnimationFrame: () => { pending = null; },
    },
    advance(n) {
      for (let i = 0; i < n; i++) {
        frame++;
        const next = pending;
        pending = null;
        next?.(now());
      }
    },
    get requests() { return requests; },
    get pending() { return !!pending; },
  };
}

// Append a real material/effect chain to an image. Each entry supplies one fragment shader.
function effects(files, layer, ...shaders) {
  const name = "effects/" + layer.name;
  layer.effects = [{ name: "filter", file: name + ".json" }];
  files[name + ".json"] = { passes: [{ material: name + "/material.json" }] };
  files[name + "/material.json"] = { passes: shaders.map((src, i) => {
    const shader = layer.name + i;
    files["shaders/" + shader + ".vert"] = VERT;
    files["shaders/" + shader + ".frag"] = src;
    return { shader };
  }) };
}

const plain = frag("");
const timed = "uniform float g_Time;\nvoid main() { gl_FragColor = vec4(frac(g_Time), 0.0, 0.0, 1.0); }";
const sample = "uniform sampler2D g_Texture0;\nvoid main() { gl_FragColor = texSample2D(g_Texture0, gl_FragCoord.xy / vec2(64.0, 32.0)); }";
const pulse = "uniform float g_Time;\nuniform sampler2D g_Texture0;\nvoid main() { gl_FragColor = abs(sin(g_Time)) * texSample2D(g_Texture0, gl_FragCoord.xy / vec2(64.0, 32.0)); }";

test("a still scene with bloom draws once in ten seconds, plus one full-frame capture", async () => {
  const screen = display();
  const { scene, warnings } = await loadScene({ image: frag("#if 0\nuniform float g_Time;\n#endif") },
    (_, data) => { data.general.bloom = true; }, screen.context);
  let draws = 0, copies = 0, capturedAt;
  scene.gl.drawArrays = () => draws++;
  scene.gl.blitFramebuffer = () => copies++;
  scene.canvas.toDataURL = () => { capturedAt = copies; return "jpeg"; };
  scene.setFit("cover", 16, 32);
  scene.start();
  screen.advance(240);
  const full = !scene.clip;
  assert.equal(scene.frameDataUrl(), "jpeg");
  scene.setFit("contain", 16, 32);
  scene.setPaused(true);
  scene.setPaused(false);
  screen.advance(360);
  assert.deepEqual(warnings, []);
  assert.deepEqual({ draws, copies, requests: screen.requests }, { draws: 14, copies: 2, requests: 1 });
  assert.ok(full, "a later fit change can reveal the margins");
  assert.equal(capturedAt, 2, "the canvas is refreshed immediately before capture");
  assert.equal(scene.stats.frames, 1);
  assert.equal(screen.pending, false);
});

test("a still scene started paused can draw its first frame on resume", async () => {
  const screen = display();
  const { scene } = await loadScene({ image: plain }, null, screen.context);
  scene.setPaused(true);
  scene.start();
  screen.advance(60);
  assert.equal(screen.pending, false);
  assert.equal(scene.time, 0);
  scene.setPaused(false);
  screen.advance(60);
  assert.equal(scene.frame, 1);
  assert.ok(scene.time < 0.02);
  assert.equal(screen.pending, false);
});

test("changing uniforms, parallax, media and framebuffer reads keep the clock running", async () => {
  for (const uniform of ["float g_Time", "float g_Daytime", "float g_Frametime", "vec2 g_ParallaxPosition",
    "vec2 g_PointerPosition", "vec2 g_PointerPositionLast", "float g_AudioSpectrum32Right[32]",
    "parallax", "$mediaThumbnail", "_rt_FullFrameBuffer"]) {
    const screen = display();
    const sampler = uniform.startsWith("$") || uniform.startsWith("_");
    const shader = sampler ? sample : uniform === "parallax" ? plain : frag("uniform " + uniform + ";");
    const { scene, warnings } = await loadScene({ live: shader }, (f, data) => {
      if (sampler) f["materials/live.json"].passes[0].textures = [uniform];
      if (uniform === "parallax") data.general.cameraparallax = true;
    }, screen.context);
    scene.start();
    screen.advance(60);
    assert.deepEqual(warnings, [], uniform);
    assert.ok(scene.frame >= 30 && screen.pending, uniform);
  }
});

test("a disabled property effect doesn't keep input streams or a frame clock alive", async () => {
  for (const enabled of [false, true]) {
    const { scene, warnings } = await loadScene({ wall: plain }, (f, data) => {
      const layer = data.objects[0];
      effects(f, layer, frag("uniform vec2 g_PointerPosition;\nuniform float g_AudioSpectrum16Left[16];\nuniform sampler2D g_Texture1;"));
      layer.effects[0].visible = { value: enabled };
      f["effects/wall/material.json"].passes[0].textures = [null, "$mediaThumbnail"];
    });
    assert.deepEqual(warnings, []);
    assert.equal(scene.wantsAudio, enabled);
    assert.equal(scene.wantsMedia, enabled);
    assert.equal(scene.wantsPointer, enabled);
    assert.equal(scene.still, !enabled);
  }
});

test("unrelated animation leaves disabled inputs off and animated visibility keeps them available", async () => {
  for (const visibleLater of [false, true]) {
    const { scene, warnings } = await loadScene({ wall: plain, clock: plain }, (f, data) => {
      const [wall, clock] = data.objects;
      const animation = { c0: [{ frame: 0, value: 0 }, { frame: 1, value: 1 }] };
      clock.alpha = { value: 1, animation };
      effects(f, wall, frag("uniform vec2 g_PointerPosition;\nuniform float g_AudioSpectrum16Left[16];\nuniform sampler2D g_Texture1;"));
      wall.effects[0].visible = { value: false, animation: visibleLater ? animation : undefined };
      f["effects/wall/material.json"].passes[0].textures = [null, "$mediaThumbnail"];
    });
    assert.deepEqual(warnings, []);
    assert.equal(scene.wantsAudio, visibleLater);
    assert.equal(scene.wantsMedia, visibleLater);
    assert.equal(scene.wantsPointer, visibleLater);
    assert.equal(scene.still, false);
  }
});

test("an aborted embedded bitmap stops later decodes and never reaches the GPU", async () => {
  const started = Promise.withResolvers(), decoded = Promise.withResolvers();
  let decodes = 0, closed = 0, uploads = 0;
  const { scene } = await loadScene({ wall: plain }, (_f, _data, WE) => {
    WE.parseTex = () => ({ fif: 1, images: Array.from({ length: 32 }, () => [{ data: new Uint8Array(4) }]) });
  }, { Blob, createImageBitmap() { decodes++; started.resolve(); return decoded.promise; } });
  const controller = new AbortController();
  scene.opts.signal = controller.signal;
  scene.assets.bytes = async () => new Uint8Array(1);
  scene.gl.getExtension = () => null;
  scene.gl.texImage2D = () => { uploads++; };
  const pending = scene.texture("multi-image");
  await started.promise;
  controller.abort();
  scene.destroy();
  decoded.resolve({ width: 1, height: 1, close() { closed++; } });
  assert.equal(await pending, scene.white);
  assert.equal(decodes, 1);
  assert.equal(uploads, 0);
  assert.equal(closed, 1);
});

test("a live final pass reuses its static input and still sees time, parallax and the correct texture", async () => {
  const { scene, warnings } = await loadScene({ wall: plain }, (f, data) => {
    effects(f, data.objects[0], sample, sample, pulse);
    f["shaders/wall0.vert"] = "attribute vec3 a_Position;\nvoid main() { gl_Position = vec4(a_Position, 1.0); }";
    Object.assign(data.general, { cameraparallax: true, cameraparallaxamount: 1 });
  });
  const gl = scene.gl, times = [], inputs = [], offsets = [], units = [];
  let draws = 0, texture, dest, offset;
  gl.bindFramebuffer = (type, fb) => { if (type === gl.FRAMEBUFFER) dest = fb; };
  gl.bindTexture = (_, t) => { texture = t; };
  gl.uniform1i = (u, i) => units.push(i);
  gl.uniform1f = (u, v) => { if (u.name === "g_Time") times.push(v); };
  gl.uniformMatrix4fv = (_, transpose, m) => { offset = m[12]; };
  gl.drawArrays = () => {
    draws++;
    if (dest === scene.sceneTarget.fb) { inputs.push(texture); offsets.push(offset); }
  };
  for (let i = 1; i <= 300; i++) {
    if (i === 2) scene.setPointer(0.9, 0.5);
    scene.renderAt(i / 30);
  }
  assert.deepEqual(warnings, []);
  assert.equal(draws, 303, "three offscreen draws and 300 final draws");
  assert.ok(inputs[0] && inputs.every((t) => t === inputs[0]));
  assert.equal(inputs.length, 300);
  assert.deepEqual(units, [0, 0, 0], "one sampler assignment per linked program");
  assert.notEqual(offsets[0], offsets[1]);
  assert.deepEqual(times, Array.from({ length: 300 }, (_, i) => (i + 1) / 30));
  const scratch = scene.borrow(64, 32);
  assert.notEqual(scratch.tex, inputs[0], "the next layer can't overwrite the cached input");
});

test("an animated shader keeps drawing without re-uploading unchanged vertices", async () => {
  const { scene, warnings } = await loadScene({ wall: timed });
  const vertices = [], times = [];
  let draws = 0;
  scene.gl.bufferSubData = (_, offset, data) => vertices.push([...data]);
  scene.gl.drawArrays = () => draws++;
  scene.gl.uniform1f = (u, v) => { if (u.name === "g_Time") times.push(v); };
  for (let i = 1; i <= 300; i++) scene.renderAt(i / 30);
  assert.deepEqual(warnings, []);
  assert.equal(draws, 300);
  assert.equal(times.length, 300);
  assert.equal(vertices.length, 1);
  scene.quad(-32, -16, 32, 16, 0.75, 0.5);
  scene.quad(-32, -16, 32, 16, 0.75, 0.5);
  scene.quad(-31, -16, 32, 16, 0.75, 0.5);
  scene.renderAt(11);
  assert.equal(vertices.length, 4);
  assert.equal(vertices[1][13], 0.75);
  assert.equal(vertices[1][4], 0.5);
  assert.equal(vertices[2][0], -31);
  assert.deepEqual(vertices[3], vertices[0]);
});

test("named targets and previous inputs change hands while missing samplers stay white", async () => {
  const { scene, warnings } = await loadScene({ wall: plain }, (f, data) => {
    effects(f, data.objects[0], sample, frag("uniform sampler2D g_Texture0;\nuniform sampler2D g_Texture1;\nuniform sampler2D g_Texture2;\nuniform vec4 g_Texture1Resolution;"));
    const [first, second] = f["effects/wall/material.json"].passes;
    f["first.json"] = { passes: [first] };
    f["second.json"] = { passes: [second] };
    f["effects/wall.json"] = {
      fbos: [{ name: "half", scale: 2 }],
      passes: [
        { material: "first.json", target: "half" },
        { material: "second.json", bind: [{ index: 0, name: "previous" }, { index: 1, name: "half" }] },
      ],
    };
  });
  const gl = scene.gl, textures = [], sizes = [];
  const half = scene.layers[0].effects[0].passes[0].fbos.get("half");
  let active = 0, dest, before;
  gl.activeTexture = (unit) => { active = unit - gl.TEXTURE0; };
  gl.bindTexture = (_, tex) => { textures[active] = tex; };
  gl.bindFramebuffer = (type, fb) => { if (type === gl.FRAMEBUFFER) dest = fb; };
  gl.uniform4f = (_, ...v) => sizes.push(v);
  gl.drawArrays = () => {
    if (dest === half.fb) before = textures[0];
    if (dest === scene.sceneTarget.fb) {
      assert.ok(before && before !== half.tex && before !== scene.white.tex);
      assert.equal(textures[0], before);
      assert.equal(textures[1], half.tex);
      assert.equal(textures[2], scene.white.tex);
      assert.equal(active, 0);
    }
  };
  scene.renderAt(1);
  scene.renderAt(2);
  assert.deepEqual(warnings, []);
  assert.deepEqual(sizes, [[32, 16, 32, 16], [32, 16, 32, 16]]);
});

test("animated inputs, shared targets and partial writes are redrawn on every frame", async () => {
  for (const kind of ["time", "audio", "cover", "background", "composite", "discard", "vertex", "timeline", "passthrough"]) {
    const shader = {
      time: timed, audio: frag("uniform float g_AudioSpectrum16Left[16];"),
      discard: "void main() { if (gl_FragCoord.x < 1.0) discard; gl_FragColor = vec4(1.0); }",
    }[kind] || sample;
    const { scene, warnings } = await loadScene({ wall: shader }, (f, data) => {
      const layer = data.objects[0];
      effects(f, layer, timed);
      if (kind === "timeline") layer.alpha = { value: 1, animation: { c0: [{ frame: 0, value: 0.5 }] } };
      if (kind === "vertex") f["shaders/wall.vert"] = VERT.replace("vec4(a_Position,", "vec4(a_Position * 0.5,");
      if (kind === "passthrough") f[layer.image].passthrough = true;
      if (kind === "composite") f["effects/wall/material.json"].passes[0].textures = [null, "_rt_imageLayerComposite_1_a"];
      if (kind === "cover") f["materials/wall.json"].passes[0].textures = ["$mediaPreviousThumbnail"];
      if (kind === "background") f["materials/wall.json"].passes[0].textures = ["_rt_MipMappedFrameBuffer"];
    });
    let draws = 0;
    const levels = [];
    scene.gl.drawArrays = () => draws++;
    scene.gl.uniform1fv = (_, v) => levels.push(v[0]);
    scene.renderAt(1);
    scene.setSpectrum(Array(128).fill(0.75));
    scene.renderAt(2);
    assert.deepEqual(warnings, [], kind);
    assert.equal(draws, 4, kind);
    if (kind === "audio") assert.deepEqual(levels, [0, 0.75]);
  }
});

test("partial writes keep the original scratch pool order for other layers of the same size", async () => {
  const discard = "void main() { if (gl_FragCoord.x < 1.0) discard; gl_FragColor = vec4(1.0); }";
  const { scene, warnings } = await loadScene({ wall: plain, mask: discard }, (f, data) => {
    for (const layer of data.objects) effects(f, layer, timed);
  });
  const scratch = [];
  const draw = scene.drawPass.bind(scene);
  scene.drawPass = (p, dest, ...rest) => {
    if (dest !== scene.sceneTarget) scratch.push(dest);
    return draw(p, dest, ...rest);
  };
  scene.renderAt(1);
  scene.renderAt(2);
  assert.deepEqual(warnings, []);
  assert.equal(scratch.length, 4);
  assert.notEqual(scratch[0], scratch[1]);
  assert.equal(scratch[0], scratch[2]);
  assert.equal(scratch[1], scratch[3]);
});

test("a keyframed parent moves its child while the image's local effect stays fixed", async () => {
  const { scene, warnings } = await loadScene({ child: plain }, (f, data) => {
    data.objects[0].parent = 2;
    data.objects.push({ id: 2, origin: { value: "0 0 0", animation: {
      options: { fps: 1, length: 2 }, c0: [{ frame: 0, value: 0 }, { frame: 1, value: 4 }],
    } } });
    effects(f, data.objects[0], sample);
  });
  const left = [];
  scene.gl.bufferSubData = (_, offset, data) => left.push(data[0]);
  scene.renderAt(0);
  scene.renderAt(0.5);
  assert.deepEqual(warnings, []);
  assert.deepEqual(left, [0, -32, -30]);
});

test("sprite sheets and embedded video keep updating inside an otherwise static effect", async () => {
  for (const video of [false, true]) {
    const screen = display();
    const media = { readyState: 2, paused: false, play: async () => {} };
    const { scene, warnings } = await loadScene({ wall: frag("uniform sampler2D g_Texture0;\nuniform vec2 g_Texture0Translation;") }, (f, data, WE) => {
      f["materials/wall.json"].passes[0].textures = ["moving"];
      f["materials/moving.tex"] = "fixture";
      WE.parseTex = () => ({
        width: 2, height: 1, texWidth: 2, texHeight: 1, format: 0, flags: 0, fif: -1, mp4: video,
        images: [[{ width: 2, height: 1, data: new Uint8Array(8) }]],
        frames: video ? null : [0, 1].map((x) => ({ x, y: 0, time: 0.5, image: 0 })),
      });
      effects(f, data.objects[0], sample);
    }, { ...screen.context, document: { createElement: () => media }, URL: { createObjectURL: () => "blob:fixture" } });
    let uploads = 0, draws = 0, offset = 0;
    scene.gl.uniform2f = (_, x) => { offset = x; };
    scene.gl.texImage2D = (...args) => { if (args.at(-1) === media) uploads++; };
    scene.gl.drawArrays = () => draws++;
    scene.start();
    screen.advance(45);
    assert.deepEqual(warnings, []);
    assert.ok(draws >= 44 && screen.pending);
    if (video) assert.equal(uploads, scene.frame);
    else assert.equal(offset, 0.5);
  }
});

test("particles and puppet geometry stay live with static shaders", async () => {
  for (const kind of ["particle", "puppet"]) {
    const screen = display();
    const { scene, warnings } = await loadScene({ wall: plain }, (f, data, WE) => {
      if (kind === "particle") {
        data.objects.push({ id: 2, particle: "particle.json" });
        f["particle.json"] = { maxcount: 1, material: "materials/wall.json" };
      } else {
        f["models/wall.json"].puppet = "rig.mdl";
        WE.loadPuppet = async () => ({ bones: [], draw() {} });
      }
    }, screen.context);
    scene.start();
    screen.advance(60);
    assert.deepEqual(warnings, [], kind);
    assert.ok(scene.frame >= 30 && screen.pending, kind);
  }
});

test("scripts can still toggle effects, even from a different layer", async () => {
  const screen = display();
  const { scene, warnings } = await loadScene({ wall: plain, controller: plain }, (f, data) => {
    effects(f, data.objects[0], sample);
    data.objects[1].alpha = { value: 1, script: "export function update() { return 1; }" };
    f["scripts/jsclasses/baseclasses.js"] = "class Vec3 {}";
  }, { ...screen.context, Worker: class { postMessage() {} } });
  let draws = 0;
  scene.gl.drawArrays = () => draws++;
  scene.start();
  screen.advance(1);
  assert.equal(draws, 3);
  scene.worker.onmessage({ data: { type: "frame", ops: [["effect", 1, "filter", false]] } });
  screen.advance(1);
  assert.deepEqual(warnings, []);
  assert.equal(draws, 5);
  assert.ok(screen.pending);
});

test("the retained texture budget covers one 4096 by 2048 RGBA8 image, or neither image in HDR", async () => {
  for (const hdr of [false, true]) {
    const { scene, warnings } = await loadScene({ a: plain, b: plain }, (f, data) => {
      data.general.hdr = hdr;
      for (const layer of data.objects) {
        layer.size = "4096 2048";
        effects(f, layer, timed);
      }
    });
    let draws = 0;
    scene.gl.drawArrays = () => draws++;
    scene.renderAt(1);
    scene.renderAt(2);
    assert.deepEqual(warnings, []);
    assert.equal(draws, hdr ? 8 : 7);
  }
});
