"use strict";
// Loads whole (tiny) scenes through WE.Scene.load() against a stand-in WebGL2, so a mistake anywhere
// in the load path fails here rather than on every scene wallpaper.
const test = require("node:test");
const assert = require("node:assert");
const { loadScene, frag } = require("./scene-fixture.js");

test("a scene with a shader pass loads", async () => {
  const { scene, warnings } = await loadScene({ plain: frag("") });
  assert.deepStrictEqual(warnings, []);
  assert.strictEqual(scene.width, 64);
  assert.strictEqual(scene.height, 32);
  assert.ok(scene.layers.some((l) => l.base));
  assert.strictEqual(scene.wantsAudio, false);
});

test("a shader that reads the audio spectrum asks for audio", async () => {
  const { scene } = await loadScene({ bars: frag("uniform float g_AudioSpectrum16Left[16];") });
  assert.strictEqual(scene.wantsAudio, true);
});

test("a shader that fails to build costs only its own layer", async () => {
  const { scene, warnings } = await loadScene({ broken: frag("BROKEN"), plain: frag("") });
  assert.strictEqual(warnings.length, 1);
  assert.match(warnings[0], /^object "broken":/);
  assert.ok(scene.layers.some((l) => l.base));
  assert.strictEqual(scene.wantsAudio, false);
});

// The source declares a framebuffer sampler even when the compiled variant doesn't use it.
const background = (name) => `uniform sampler2D g_Texture3; // {"default":"${name}"}`;

test("disabled particle refraction doesn't copy the scene, even for a resolution query", async () => {
  const { scene, warnings } = await loadScene({
    particles: frag(`#if 0\n${background("_rt_FullFrameBuffer")}\n#endif`),
    size: frag(`#if 0\n${background("_rt_MipMappedFrameBuffer")}\n#endif\nuniform vec4 g_Texture3Resolution;`),
  });
  const gl = scene.gl;
  let copies = 0, size;
  gl.blitFramebuffer = () => copies++;
  gl.uniform4f = (_, ...v) => { size = v; };
  scene.renderAt(1);
  assert.deepStrictEqual(warnings, []);
  assert.strictEqual(scene.draws, 2);
  assert.strictEqual(copies, 1, "only the final copy to the canvas");
  assert.strictEqual(scene.snapshot, undefined);
  assert.deepStrictEqual(size, [64, 32, 64, 32]);
});

test("live background samplers see the full image and take a fresh copy after each draw", async () => {
  const { scene, warnings } = await loadScene({
    reflect: frag(background("_rt_MipMappedFrameBuffer")),
    refract: frag(background("_rt_FullFrameBuffer")),
  });
  let copies = 0;
  scene.gl.blitFramebuffer = () => copies++;
  scene.setFit("cover", 16, 32);
  scene.renderAt(1);
  assert.deepStrictEqual(warnings, []);
  assert.ok(!scene.clip);
  assert.strictEqual(copies, 3);
});

test("cover clips only the hidden margins and still captures the whole scene", async () => {
  const { scene, warnings } = await loadScene({ plain: frag("") });
  const gl = scene.gl, draws = [];
  let box, enabled = false;
  gl.scissor = (...v) => { box = v; };
  gl.enable = (flag) => { if (flag === gl.SCISSOR_TEST) enabled = true; };
  gl.disable = (flag) => { if (flag === gl.SCISSOR_TEST) enabled = false; };
  gl.drawArrays = () => draws.push(enabled ? box : null);
  gl.blitFramebuffer = () => assert.ok(!enabled);
  scene.canvas.toDataURL = () => "";
  scene.setFit("cover", 16, 32);
  scene.renderAt(1);
  scene.frameDataUrl();
  scene.renderAt(2);
  scene.setFit("contain", 16, 32);
  scene.renderAt(3);
  scene.setFit("cover", 64, 16);
  scene.renderAt(4);
  assert.deepStrictEqual(warnings, []);
  assert.deepStrictEqual(draws, [[22, 0, 20, 32], null, [22, 0, 20, 32], null, [0, 6, 64, 20]]);
});

test("bloom keeps the margins, and a paused fit change exposes a complete frame", async () => {
  const { scene } = await loadScene({ plain: frag("") });
  scene.setFit("cover", 16, 32);
  scene.bloom = {};
  scene.applyBloom = () => scene.sceneTarget;
  scene.renderAt(1);
  assert.ok(!scene.clip);
  scene.bloom = null;
  scene.renderAt(2);
  assert.ok(scene.clip);
  scene.running = scene.paused = true;
  scene.setFit("contain", 16, 32);
  assert.ok(!scene.clip);
  assert.strictEqual(scene.time, 2);
  assert.strictEqual(scene.frame, 3);
});
