// Exercise the production controls with deterministic media events. The separate
// check.cjs suite covers decoding and timing with real audio and video.
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const path = require("node:path");

async function check(browser, player, native) {
  const p = await browser.newPage({
    userAgent: native ? "Macintosh Safari" : "Chromium/120",
  });
  try {
    await p.route("**/*", r => r.fulfill({
      contentType: "text/html",
      body: '<video id="video_player"></video><div id="watch-controls">' +
        '<select id="watch-quality"></select><span id="watch-note"></span>' +
        '<a id="watch-original"></a><button id="watch-retry"></button></div>',
    }));
    await p.goto("https://files.example.test/web/client/files");
    await p.evaluate(native => {
      const v = document.querySelector("video");
      const low = [640, 360, 600], high = [1280, 720, 2400];
      let attempts = 0, paused = true;
      window.fetch = async url => {
        if (!url.endsWith("/start")) return new Response();
        if (++attempts === 2) return new Response(null, { status: 503 });
        const tiers = attempts === 3 ? [high, low] : [low, high];
        return { ok: true, json: async () => ({ duration: 90, id: "sample", tiers }) };
      };
      Object.defineProperties(v, {
        duration: { value: 90 },
        paused: { get: () => paused },
        currentTime: { value: 0, writable: true },
        error: { value: { code: 2 } },
        src: { value: "", writable: true },
      });
      v.canPlayType = () => native ? "probably" : "";
      v.pause = () => { paused = true; };
      v.load = () => { v.currentTime = 0; v.pause(); };
      v.play = async () => { paused = false; };
      window.Hls = class {
        static isSupported() { return true; }
        static Events = { MANIFEST_PARSED: "ready", ERROR: "failure" };
        static ErrorTypes = { MEDIA_ERROR: "media" };
        constructor(options) {
          window.engine = this;
          this.handlers = {};
          this.config = options;
          this.levels = [low, high].map(([width, height]) => ({ width, height }));
        }
        on(event, callback) { this.handlers[event] = callback; }
        attachMedia() {}
        loadSource() {}
        destroy() {}
      };
    }, native);
    await p.addScriptTag({ path: player });
    const result = await p.evaluate(async native => {
      const v = document.querySelector("video");
      const q = document.querySelector("#watch-quality");
      const retry = document.querySelector("#watch-retry");
      const settle = () => new Promise(resolve => setTimeout(resolve, 0));
      const open = () => NASVideo.open("movie.mp4", "/web/client/files?path=/movie.mp4");
      const ready = async () => {
        await settle();
        if (!native) {
          if (!q.disabled) throw Error("Quality enabled before playlist was ready");
          engine.handlers.ready();
        }
        if (q.disabled) throw Error("Quality did not become available: " + document.querySelector("#watch-note").textContent);
        v.onloadedmetadata();
        if (!native) engine.handlers.ready();
        if (!v.paused) v.onplaying();
      };
      open();
      await ready();
      v.currentTime = 42;
      q.value = "1";
      q.onchange();
      if (native) v.onerror();
      else engine.handlers.failure(null, { fatal: true, type: "network" });
      v.currentTime = 0; // The decoder discarded its timeline after the error.
      if (retry.hidden) throw Error("No retry after stream failure");
      // The decoder may still have playable data after a fatal network error.
      const failureMessage = document.querySelector("#watch-note").textContent;
      v.onplaying();
      if (retry.hidden || document.querySelector("#watch-note").textContent !== failureMessage)
        throw Error("Late play event cleared the failure");
      if (!native && (engine.currentLevel !== undefined || engine.nextLevel !== 1))
        throw Error("Changing quality requested an immediate buffer flush");
      retry.click();
      await settle();
      if (retry.hidden) throw Error("No retry after failed restart");
      retry.click();
      await ready();
      const resumed = {
        time: v.currentTime, paused: v.paused, quality: q.value, hidden: retry.hidden,
        fixed: native ? v.src.endsWith("/0/index.m3u8") :
          (engine.currentLevel === 1 || engine.nextLevel === 1),
      };
      NASVideo.stop();
      open();
      await ready();
      return { resumed, fresh: [v.currentTime, q.value] };
    }, native);
    assert.deepEqual(result, {
      resumed: { time: 42, paused: false, quality: "0", hidden: true, fixed: true },
      fresh: [0, "auto"],
    });
    console.log(native ? "Native" : "hls.js", "retry, reordered qualities and clean reopen passed");
    if (!native) return;
    await p.clock.install();
    await p.evaluate(() => {
      NASVideo.stop();
      window.attempt = 0;
      window.fetch = async (url, options) => {
        if (!url.endsWith("/start")) return new Response();
        const wait = () => new Promise((resolve, reject) => {
          options.signal.addEventListener("abort", () => reject(options.signal.reason));
        });
        if (++window.attempt === 1) return wait();
        if (window.attempt === 2) return { ok: true, json: wait };
        return { ok: true, json: async () => ({
          id: "sample", duration: 90, tiers: [[640, 360, 600]],
        }) };
      };
      window.openMovie = () => NASVideo.open("clip.mp4", "/web/client/files?path=/clip.mp4");
      openMovie();
    });
    const status = () => p.evaluate(() => ({
      retry: !document.querySelector("#watch-retry").hidden,
      note: document.querySelector("#watch-note").textContent,
      active: !document.querySelector("#watch-controls").hidden,
    }));
    const retry = () => p.evaluate(() => document.querySelector("#watch-retry").click());
    for (let step = 0; step < 2; step++) {
      if (step) await retry();
      await p.clock.fastForward(59000);
      assert.equal((await status()).retry, false);
      await p.clock.fastForward(1100);
      assert.equal((await status()).retry, true);
      assert.match((await status()).note, /timed out/);
    }
    await retry();
    assert.equal((await status()).retry, false);
    await p.evaluate(() => {
      document.querySelector("video").onloadedmetadata();
      NASVideo.stop();
      window.attempt = 0;
      openMovie();
      NASVideo.stop();
      window.attempt = 2;
      openMovie();
    });
    await p.evaluate(() => document.querySelector("video").onplaying());
    await p.clock.fastForward(65000);
    assert.equal((await status()).retry, false);
    assert.equal((await status()).active, true);
    await p.evaluate(() => {
      NASVideo.stop();
      delete window.Hls;
      document.querySelector("video").canPlayType = () => "";
      const append = document.head.appendChild.bind(document.head);
      window.loads = 0;
      document.head.appendChild = node => {
        if (node.src?.endsWith("/hls.min.js")) {
          window.loads++;
          return node; // Never completes.
        }
        return append(node);
      };
      openMovie();
    });
    await p.clock.fastForward(31000);
    assert.equal((await status()).retry, true);
    await retry();
    assert.equal(await p.evaluate(() => window.loads), 2);
    await p.evaluate(() => NASVideo.stop());
    await p.clock.fastForward(65000);
    assert.equal((await status()).active, false);
    assert.equal((await status()).note, "");
    console.log("Startup, partial response and script timeouts, retry and closing during startup passed");
  } finally {
    await p.close();
  }
}

async function run(player) {
  const b = await chromium.launch({channel: "chrome", headless: true});
  try {
    for (const native of [true, false]) await check(b, player, native);
  } finally {
    await b.close();
  }
}
if (require.main === module) run(path.join(__dirname, "player.js")).catch(e => {
  console.error(e);
  process.exitCode = 1;
});
module.exports = check;
