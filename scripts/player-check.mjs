// Offline, real WebGL2 smoke test. Drive the same player entry point as a desktop window,
// with only the IPC bridge and the in-memory wallpaper files replaced.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { parseArgs } from "node:util";
import { files, VERT } from "../app/ui/tests/scene-fixture.js";

const { values } = parseArgs({ options: {
  modules: { type: "string", default: process.cwd() },
  channel: { type: "string", default: "msedge" },
} });
const { chromium } = createRequire(path.resolve(values.modules, "x.js"))("playwright-core");
const red = "void main() { gl_FragColor = vec4(1.0, 0.0, 0.0, 1.0); }";
const still = files({ card: red });
const animated = files({ card: red });
animated["scene.json"].objects[0].effects = [{ name: "pulse", file: "effects/pulse.json" }];
animated["effects/pulse.json"] = { passes: [{ material: "effects/pulse/material.json" }] };
animated["effects/pulse/material.json"] = { passes: [{ shader: "pulse" }] };
animated["shaders/pulse.vert"] = VERT;
animated["shaders/pulse.frag"] = `uniform float g_Time;
uniform sampler2D g_Texture0;
void main() { gl_FragColor = vec4(frac(g_Time) * texSample2D(g_Texture0, vec2(0.5)).rgb, 1.0); }`;
const particles = files({ card: red });
particles["scene.json"].objects.push({ id: 2, name: "cursor", particle: "spark.json", origin: "32 16 0" });
particles["spark.json"] = {
  material: "materials/spark.json", controlpoint: [{ id: 0, flags: 1 }],
  maxcount: 8, emitter: [{ rate: 10, instantaneous: 2, distancemax: 0 }],
};
particles["materials/spark.json"] = { passes: [{ shader: "spark" }] };
particles["shaders/spark.vert"] = `attribute vec3 a_Position;
attribute vec4 a_TexCoordVec4;
uniform mat4 g_ModelViewProjectionMatrix;
void main() {
  vec2 p = a_Position.xy + (a_TexCoordVec4.xy - vec2(0.5)) * 16.0;
  gl_Position = mul(vec4(p, 0.0, 1.0), g_ModelViewProjectionMatrix);
}`;
particles["shaders/spark.frag"] = "void main() { gl_FragColor = vec4(0.0, 1.0, 0.0, 1.0); }";

const browser = await chromium.launch({ channel: values.channel, headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 640, height: 320 }, offline: true });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript((projects) => {
    const state = {
      kind: "scene", src: "still/scene/", fit: "cover", rect: [0, 0, 640, 320], shade: [],
      muted: true, paused: false, speed: 1, sceneFps: 15, volume: 0.5,
    };
    const fixture = window.fixture = { logs: [], cursor: 0 };
    fixture.show = (patch) => fixture.notify({ payload: { ...Object.assign(state, patch) } });
    fixture.scene = () => [...document.querySelectorAll("canvas.on")].at(-1)?.scene;
    fixture.pixel = (time) => {
      const scene = fixture.scene(), gl = scene.gl;
      scene.renderAt(time, true);
      const pixel = new Uint8Array(4);
      gl.readPixels(gl.drawingBufferWidth / 2, gl.drawingBufferHeight / 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      return [[...pixel], gl.getError()];
    };
    window.fetch = async (url) => {
      const [, project, , ...file] = new URL(url).pathname.split("/");
      const body = projects[project]?.[file.join("/")];
      if (body == null) return new Response("", { status: 404 });
      return new Response(typeof body === "string" ? body : JSON.stringify(body));
    };
    window.__TAURI__ = {
      core: {
        convertFileSrc: () => "https://media.invalid/",
        invoke: async (cmd, args) => {
          if (cmd === "player_init") return { ...state };
          if (cmd === "cursor_position") { fixture.cursor++; return [320, 160, false]; }
          if (cmd === "player_log") { fixture.logs.push(args.msg); console.log(args.msg); }
          return null;
        },
      },
      webviewWindow: { getCurrentWebviewWindow: () => ({ listen: async (_, fn) => { fixture.notify = fn; } }) },
    };
  }, { still, animated, particles });
  const frames = (n) => page.evaluate(async (n) => {
    for (let i = 0; i < n; i++) await new Promise(requestAnimationFrame);
  }, n);
  try {
    await page.goto(new URL("../app/ui/player.html", import.meta.url).href);
    await page.waitForFunction(() => fixture.scene()?.frame || fixture.logs.length);
    await frames(5);
    assert.deepEqual(await page.evaluate(() => {
      const s = fixture.scene();
      return [s?.still, s?.frame, s?.fps, s?.raf, fixture.cursor];
    }), [true, 1, 15, 0, 0]);
    assert.deepEqual(await page.evaluate(() => fixture.pixel(0)), [[255, 0, 0, 255], 0]);
    await page.evaluate(() => fixture.show({ src: "animated/scene/" }));
    await page.waitForFunction(() => fixture.scene()?.layers[0]?.cachedInput && fixture.scene().frame >= 3);
    const pixels = await page.evaluate(() => {
      const s = fixture.scene(), first = s.layers[0].cachedInput;
      fixture.show({ sceneFps: 60, paused: true });
      const samples = [fixture.pixel(1.25), fixture.pixel(1.75)];
      return [fixture.scene() === s, s.fps, s.paused, first === s.layers[0].cachedInput, samples];
    });
    assert.deepEqual(pixels.slice(0, 4), [true, 60, true, true]);
    for (const [i, [[r, g, b, a], error]] of pixels[4].entries()) {
      assert.deepEqual([g, b, a, error], [0, 0, 255, 0]);
      assert.ok(Math.abs(r - [64, 191][i]) <= 1);
    }
    const paused = await page.evaluate(() => fixture.scene().frame);
    await frames(4);
    assert.equal(await page.evaluate(() => fixture.scene().frame), paused);
    await page.evaluate(() => fixture.show({ paused: false }));
    await page.waitForFunction((frame) => fixture.scene().frame > frame, paused);
    await page.evaluate(() => fixture.show({ src: "particles/scene/" }));
    await page.waitForFunction(() => fixture.scene()?.pointerSeen && fixture.scene().frame >= 3);
    assert.deepEqual(await page.evaluate(() => {
      const s = fixture.scene(), part = s.layers.find((l) => l.parts).parts[0];
      return [fixture.cursor > 0, part.sys.count > 0, part.mesh.stride, ...fixture.pixel(s.time)];
    }), [true, true, 11, [0, 255, 0, 255], 0]);
    await page.waitForFunction(() => document.querySelectorAll("canvas").length === 1);
    assert.deepEqual(errors, []);
    assert.deepEqual(await page.evaluate(() => fixture.logs), []);
    console.log("WebGL2 stills, animated effect pixels, frame limits, pause, cursor particles and disposal passed in", browser.version());
  } catch (error) {
    console.error({ errors, logs: await page.evaluate(() => window.fixture?.logs) });
    throw error;
  }
} finally {
  await browser.close();
}
