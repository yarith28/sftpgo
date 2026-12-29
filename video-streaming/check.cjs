const fs = require("node:fs"),
  http = require("node:http"),
  p = require("playwright"),
  assert = require("node:assert/strict");
const pathModule = require("node:path");
const test = JSON.parse(fs.readFileSync(process.argv[2], "utf8")),
  player = fs.readFileSync(pathModule.join(__dirname, "player.js"));
const staticDir = pathModule.resolve(__dirname, "../static");
const types = {
  ".css": "text/css",
  ".js": "application/javascript",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
};
const base = "/web/client/";
let stats;
function reset() {
  stats = { start: 0, raw: 0, frags: 0, manifest: 0, folder: 0, paths: [] };
}
function send(res, data, mime = "text/plain", headers = {}) {
  data = Buffer.from(data);
  res.writeHead(200, {
    "Content-Type": mime,
    "Content-Length": data.length,
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(data);
}
const server = http.createServer(async (req, res) => {
  try {
    if (req.headers.host !== "127.0.0.1:" + server.address().port)
      return res.writeHead(403).end();
    const url = new URL(req.url, "http://127.0.0.1");
    const path = url.pathname;
    if (path === base + "watch/hls.min.js")
      return send(
        res,
        Buffer.from(test.hls, "base64"),
        "application/javascript",
      );
    if (path.startsWith("/static/")) {
      const f = pathModule.resolve(staticDir, path.slice("/static/".length));
      if (
        !f.startsWith(staticDir + pathModule.sep) ||
        !fs.existsSync(f) ||
        !fs.statSync(f).isFile()
      )
        return res.writeHead(404).end();
      return send(
        res,
        fs.readFileSync(f),
        types[pathModule.extname(f)] || "application/octet-stream",
      );
    }
    if (path === base + "files") {
      const name = url.searchParams.get("path");
      if (!name || name === "/")
        return send(res, test.html, "text/html; charset=utf-8");
      if (name === "/Folder.mp4") {
        stats.folder++;
        return send(res, "folder opened");
      }
      stats.raw++;
      return send(res, "download test", "application/octet-stream", {
        "Content-Disposition": 'attachment; filename="sample.mkv"',
      });
    }
    if (path === base + "watch/player.js")
      return send(res, player, "application/javascript");
    if (path === base + "dirs")
      return send(res, JSON.stringify(test.items), "application/json");
    if (path === base + "watch/start") {
      stats.start++;
      let s = "";
      for await (const part of req) s += part;
      stats.paths.push(JSON.parse(s).path);
      return send(res, JSON.stringify(test.meta), "application/json");
    }
    if (path.startsWith(base + "watch/sample123/")) {
      const tail = path.slice((base + "watch/sample123/").length);
      if (!test.streams[tail]) return res.writeHead(404).end();
      if (tail.endsWith(".ts")) {
        stats.frags++;
        return send(
          res,
          Buffer.from(test.streams[tail], "base64"),
          "video/mp2t",
        );
      }
      stats.manifest++;
      return send(res, test.streams[tail], "application/vnd.apple.mpegurl");
    }
    if (path === base + "ping") return send(res, "OK");
    res.writeHead(404).end();
  } catch (err) {
    console.log(err.message);
    res.writeHead(500).end();
  }
});
async function check(engine) {
  reset();
  const browser = await p[engine].launch(
    engine === "chromium"
      ? { channel: "chrome", headless: true, args: ["--mute-audio"] }
      : { headless: true },
  );
  const mobile = engine === "webkit";
  const page = await browser.newPage({
    acceptDownloads: true,
    viewport: mobile
      ? { width: 390, height: 840 }
      : { width: 1220, height: 840 },
    hasTouch: mobile,
  });
  const errors = [];
  let downloads = 0;
  page.on("download", () => downloads++);
  page.on("pageerror", (e) => errors.push(e.message.substring(0, 140)));
  page.setDefaultTimeout(9000);
  const url = "http://127.0.0.1:" + server.address().port + base + "files";
  const dialog = page.locator("#watch-choice");
  const file = page.getByText("Short & sweet #1.MKV", { exact: true }).first();
  const movie = page.getByText("Another.mp4", { exact: true }).first();
  const choose = async (l) => (mobile ? l.tap() : l.click());
  const btn = (text) => dialog.getByText(text, { exact: true });
  try {
    await page.goto(url);
    await file.waitFor();
    await choose(file);
    await dialog.waitFor();
    assert.equal(
      await dialog.locator("#watch-filename").textContent(),
      "Short & sweet #1.MKV",
    );
    assert.equal(stats.raw + stats.start + downloads, 0);

    await btn("Play").focus();
    for (const [key, target] of [
      ["ArrowDown", "Download original"],
      ["ArrowDown", "Cancel"],
      ["ArrowUp", "Download original"],
      ["ArrowDown", "Cancel"],
    ]) {
      await page.keyboard.press(key);
      assert(await btn(target).evaluate(el => document.activeElement === el));
    }
    await page.keyboard.press("Enter");
    await dialog.waitFor({ state: "detached" });
    await movie.focus();
    await page.keyboard.press("Enter");
    await dialog.waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    assert.equal(stats.raw + stats.start + downloads, 0);
    console.log(
      engine,
      "MKV/MP4, Cancel & Escape without stream or download OK",
    );
    await choose(file);
    await choose(btn("Play"));
    await page.locator("#modal_video_player").waitFor();
    await page.waitForFunction(
      () => {
        const v = document.getElementById("video_player");
        return v.videoWidth > 0 && v.currentTime > 0.7;
      },
      null,
      { timeout: 11000 },
    );
    // Wait through both segment boundaries, ignoring initial buffering.
    await page.locator("#video_player").evaluate((v) => {
      v.addEventListener("waiting", () => { v.dataset.interrupted = "yes"; });
    });
    await page.waitForFunction(
      () => document.getElementById("video_player").currentTime > 8.5,
      null,
      { timeout: 16000 },
    );
    assert.equal(
      await page.locator("#video_player").getAttribute("data-interrupted"),
      null,
      "playback stalled after startup",
    );
    assert.equal(stats.raw + downloads, 0);
    assert.equal(stats.start, 1);
    assert.deepEqual(stats.paths, ["/Short & sweet #1.MKV"]);
    assert(stats.frags > 0 && stats.manifest > 0);
    console.log(
      engine,
      "streaming OK",
      stats,
      await page.locator("#watch-note").textContent(),
    );
    await page.keyboard.press("Escape");
    await page.locator("#modal_video_player").waitFor({ state: "hidden" });
    await page
      .locator("#file_manager_list thead th")
      .filter({ hasText: /Name/ })
      .first()
      .click();
    await choose(movie);
    await dialog.waitFor();
    assert.equal(
      await dialog.locator("#watch-filename").textContent(),
      "Another.mp4",
    );
    const [dl] = await Promise.all([
      page.waitForEvent("download"),
      choose(btn("Download original")),
    ]);
    assert.equal(dl.suggestedFilename(), "sample.mkv");
    assert.equal(stats.raw, 1);
    assert.equal(downloads, 1);
    await dialog.waitFor({ state: "detached" });
    await page
      .locator("tr")
      .filter({ hasText: "Another.mp4" })
      .locator('[data-kt-filemanager-table-action="view_media"]')
      .click();
    await page.locator("#modal_video_player").waitFor();
    await page.waitForFunction(
      () => document.querySelector("#video_player").currentTime > 1.5,
    );
    // Switching twice in a single turn leaves no time for the first
    // replacement playlist to deliver metadata.
    const position = await page.evaluate(() => {
      const v = document.querySelector("#video_player");
      const q = document.querySelector("#watch-quality");
      v.pause();
      const at = v.currentTime;
      for (const value of ["0", "1"]) {
        q.value = value;
        q.dispatchEvent(new Event("change"));
      }
      return at;
    });
    await page.waitForFunction(() => {
      const v = document.querySelector("#video_player");
      return v.readyState >= 2 && !v.seeking;
    });
    const state = await page.locator("#video_player").evaluate((v) => ({
      paused: v.paused, at: v.currentTime,
    }));
    console.log(engine, "quality change while paused", position, state);
    assert(state.paused, "quality change resumed a paused video");
    assert(Math.abs(position - state.at) < 0.4, "quality change lost the playhead");
    await page.locator("#video_player").evaluate((v) => v.play());
    await page.waitForFunction(
      (at) => document.querySelector("#video_player").currentTime > at + 0.5,
      position,
    );
    assert.equal(stats.paths[1], "/Another.mp4");
    assert.equal(stats.raw, 1);
    const video = page.locator("#video_player");
    await video.evaluate(v => v.pause());
    const extras = page.locator("#watch-extras");
    const picker = extras.locator("input");
    const cues = () => video.evaluate(v =>
      Array.from(v.textTracks).filter(t => t.mode === "showing")
        .map(t => [t.cues[0].text, t.cues[0].startTime]));
    const input = (name, data) => picker.setInputFiles({
      name, mimeType:"text/plain", buffer:Buffer.from(data),
    });
    const before = await video.boundingBox();
    await page.locator("#watch-caption-button").click();
    assert(Math.abs((await video.boundingBox()).y - before.y) < 1);
    const sample = "1\r\n00:00:01,100 --> 00:00:05,000\r\nHello\r\n";
    await input("example.srt",sample);
    await extras.locator("[data-remove]").waitFor();
    assert.deepEqual(await cues(),[["Hello",1.1]]);
    await extras.locator("[data-later]").click();
    assert(Math.abs((await cues())[0][1] - 1.2) < 0.001);
    await extras.locator("[data-zero]").click();
    await input("invalid.srt","No timestamps");
    await extras.getByText(/Choose a UTF-8/).waitFor();
    assert.deepEqual(await cues(),[["Hello",1.1]]);
    await input("example.vtt","WEBVTT\n\n00:00.400 --> 00:02.000\nWorld");
    await extras.getByText(/example.vtt/).waitFor();
    assert.deepEqual(await cues(),[["World",0.4]]);
    await page.locator("#watch-speed").selectOption("1.25");
    await extras.locator("[data-loop]").click();
    assert.deepEqual(await video.evaluate(v => [v.playbackRate, v.loop, v.paused]),[1.25,true,true]);
    await page.keyboard.press("j");
    assert.equal(await video.evaluate(v => v.currentTime),0);
    // Delay a disposable subtitle read until after dismissal.
    await page.evaluate(() => {
      const read = File.prototype.arrayBuffer;
      File.prototype.arrayBuffer = function () {
        return new Promise(resolve => {
          window.finishRead = () => resolve(read.call(this));
        });
      };
    });
    await input("delayed.srt", sample);
    await page.waitForFunction(() => !!window.finishRead);
    const dismiss = page.locator('#modal_video_player [data-bs-dismiss="modal"]');
    assert.equal(await dismiss.evaluate(el => el.tabIndex), 0);
    await dismiss.focus();
    await page.keyboard.press("Enter");
    await page.locator("#modal_video_player").waitFor({ state: "hidden" });
    await page.evaluate(() => window.finishRead());
    await page.waitForTimeout(100);
    assert.deepEqual(await cues(),[]);
    assert.deepEqual(await video.evaluate(v => [v.defaultPlaybackRate, v.loop]),[1,false]);
    assert.equal(await extras.locator("[role=status]").textContent(),"");
    console.log(engine,"SRT, WebVTT, invalid file, timing, playback controls and late read cleanup passed");
    await page.getByText("Folder.mp4", { exact: true }).click();
    await page.getByText("folder opened").waitFor();
    assert.equal(stats.folder, 1);
    assert.equal(errors.length, 0);
    console.log(
      engine,
      "row sort, explicit download, separate Play, folder OK",
    );
  } catch (e) {
    console.log(
      engine,
      "FAIL",
      e.message.slice(0, 470),
      stats,
      errors,
      await page
        .locator("#watch-note")
        .textContent({ timeout: 500 })
        .catch(() => null),
    );

    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}
if (process.argv.length < 4)
  throw new Error("Select a browser engine such as chromium or webkit");
server.listen(0, "127.0.0.1", async () => {
  try {
    for (const engine of process.argv.slice(3)) await check(engine);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
