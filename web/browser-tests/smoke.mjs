// Optional real-browser checks. Install Playwright in your development environment;
// set RT950_PLAYWRIGHT_ENTRY to its module entry when it is not locally installed.
// No device chooser is accepted and no physical radio is opened by these checks.
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import {
  firmware as syntheticFirmware,
  backupArchive,
  hash,
} from "../test/firmware-fixtures.mjs";

const entry = process.env.RT950_PLAYWRIGHT_ENTRY;
const { chromium } = await import(
  entry ? pathToFileURL(entry).href : "playwright"
);
const root = path.resolve(process.argv[2] || "out/web-client");
const output = path.resolve(process.argv[3] || "out/web-browser-checks");
await fs.mkdir(output, { recursive: true });
const releaseBytes = Buffer.from(syntheticFirmware());
const compressedRelease = gzipSync(releaseBytes);
assert(compressedRelease.length < releaseBytes.length);
const releaseAsset = {
  kind: "rx-game",
  name: "rt950-community-rx-game-unsigned.ffw",
  url: "firmware/v-compressed/rt950-community-rx-game-unsigned.ffw",
  sha256: hash(releaseBytes),
  bytes: releaseBytes.length,
  buildId: "0123456789abcdef",
};
let serveRelease = false;
let compressedDownloads = 0;
const mime = {
  ".html": "text/html",
  ".css": "text/css",
  ".mjs": "text/javascript",
  ".js": "text/javascript",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".md": "text/plain",
};
const server = http.createServer(async (req, res) => {
  try {
    const pathname = decodeURIComponent(
      new URL(req.url, "http://localhost").pathname,
    );
    // Exercise a project Pages URL, rather than only a domain-root deployment.
    if (!pathname.startsWith("/radio/")) {
      res.writeHead(404);
      res.end();
      return;
    }
    const relative = pathname.slice("/radio/".length) || "index.html";
    if (relative === "catalog.json") {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(
        JSON.stringify({
          schema: 1,
          releases: serveRelease
            ? [
                {
                  tag: "v-compressed",
                  name: "Synthetic compressed release",
                  publishedAt: "2026-12-03T00:00:00Z",
                  prerelease: true,
                  notesUrl:
                    "https://github.com/example/radio/releases/tag/v-compressed",
                  assets: [releaseAsset],
                },
              ]
            : [],
        }),
      );
      return;
    }
    if (serveRelease && relative === releaseAsset.url) {
      compressedDownloads++;
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Encoding": "gzip",
        // Reproduce Pages: wire length differs from the decoded .ffw size.
        "Content-Length": compressedRelease.length,
        "Cache-Control": "no-store",
      });
      res.end(compressedRelease);
      return;
    }
    const filename = path.resolve(root, relative);
    if (!filename.startsWith(root + path.sep)) {
      res.writeHead(403);
      res.end();
      return;
    }
    const data = await fs.readFile(filename);
    res.writeHead(200, {
      "Content-Type":
        mime[path.extname(filename)] || "application/octet-stream",
    });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}/radio/`;
let browser;
const results = [];
try {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.RT950_BROWSER_CHANNEL
      ? { channel: process.env.RT950_BROWSER_CHANNEL }
      : {}),
  });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1050 },
    acceptDownloads: true,
  });
  const page = await context.newPage();
  const errors = [],
    failed = [],
    external = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("response", (r) => {
    if (r.status() >= 400) failed.push(`${r.status()} ${r.url()}`);
  });
  page.on("request", (r) => {
    if (!r.url().startsWith(base) && !r.url().startsWith("blob:"))
      external.push(r.url());
  });
  await page.goto(base);
  await page.locator("#tab-start").waitFor({ state: "visible" });
  for (const route of ["first-install", "update", "recovery"]) {
    await page.locator(`#tab-start a[href="#${route}"]`).click();
    await page.locator(`#tab-${route}`).waitFor({ state: "visible" });
    assert.equal(await page.locator("#install").isDisabled(), true);
    await page.locator(`#tab-${route} .guide-back`).click();
    await page.locator("#tab-start").waitFor({ state: "visible" });
  }
  results.push("Start here routes guide first installation, updates and recovery without opening a radio or enabling installation.");
  await page.locator("#demo").waitFor({ state: "visible" });
  assert.equal(await page.locator("#install").isDisabled(), true);
  await page.screenshot({
    path: path.join(output, "desktop-offline.png"),
    fullPage: true,
  });
  await page.locator("#welcome-demo").click();
  await page.waitForFunction(() =>
    document.querySelector("#connection-label").textContent.includes("Demo"),
  );
  await page.waitForFunction(
    () => !document.querySelector("#refresh").disabled,
  );
  assert.match(await page.locator("#radio-display").innerText(), /145.50000/);
  await page.locator('[data-key="MENU"]').click();
  await page.waitForFunction(
    () => document.querySelector("#screen-name").textContent === "Menu",
  );
  await page.waitForFunction(
    () => !document.querySelector("#go-home").disabled,
  );
  await page.locator("#go-home").click();
  await page.waitForFunction(
    () => document.querySelector("#screen-name").textContent === "Home",
  );
  await page.waitForFunction(
    () => !document.querySelector("#refresh").disabled,
  );
  await page.locator("#frequency").fill("145.60000");
  await page.locator('#tune-form button[type="submit"]').click();
  await page.waitForFunction(() =>
    document.querySelector("#radio-display").textContent.includes("145.60000"),
  );
  results.push("Demo connects, keypad/Home and tuning update readback.");
  for (const [tool, screen] of [
    ["signals", "Signals"],
    ["morse", "Signals"],
    ["repeaters", "Repeaters"],
    ["gps", "Gps"],
    ["scope", "Scope"],
    ["counter", "Counter"],
    ["tone", "ToneSearch"],
    ["acars", "Acars"],
    ["sstv", "Sstv"],
    ["pager", "Log"],
  ]) {
    await page.locator(`[data-tool="${tool}"]`).click();
    await page.waitForFunction(
      (expected) =>
        document.querySelector("#tool-detail-title").textContent === expected &&
        !document.querySelector("#refresh").disabled,
      screen,
    );
    assert((await page.locator("#tool-detail").innerText()).length > 20);
  }
  await page.locator('[data-tool="signals"]').click();
  await page.waitForFunction(
    () =>
      document.querySelector("#tool-detail-page").textContent === "levels" &&
      !document.querySelector("#refresh").disabled,
  );
  for (const name of ["pulses", "morse", "rtty", "psk31", "levels"]) {
    await page.locator(`[data-signals-page="${name}"]`).click();
    await page.waitForFunction(
      (expected) =>
        document.querySelector("#tool-detail-page").textContent === expected &&
        !document.querySelector("#refresh").disabled,
      name,
    );
  }
  await page.locator("#draw-screen").check();
  await page.locator("#drawing-wrap").waitFor({ state: "visible" });
  assert.equal(
    await page.locator("#firmware-screen").evaluate((canvas) => canvas.width),
    240,
  );
  results.push(
    "All receive-tool shortcuts and five Signals pages read back; approximate firmware drawing renders.",
  );
  await page.screenshot({
    path: path.join(output, "desktop-tools.png"),
    fullPage: true,
  });
  await page.locator("#draw-screen").uncheck();
  await page.locator('[data-tab="events"]').click();
  await page.locator("#events-read").click();
  await page.waitForFunction(
    () =>
      document.querySelectorAll(".event-record").length === 20 &&
      !document.querySelector("#events-older").disabled,
  );
  await page.locator("#events-older").click();
  await page.waitForFunction(
    () => document.querySelectorAll(".event-record").length > 20,
  );
  await page.locator("#events-source").selectOption("Pager");
  const eventDownload = page.waitForEvent("download");
  await page.locator("#events-export").click();
  const eventPath = path.join(output, "synthetic-events.json");
  await (await eventDownload).saveAs(eventPath);
  const history = JSON.parse(await fs.readFile(eventPath, "utf8"));
  assert.equal(history.schema, "rt950.events.v1");
  assert.equal(history.synthetic, true);
  assert(
    history.records.length &&
      history.records.every((r) => r.src === "Pager" && r.synthetic),
  );
  assert(
    history.records.every((r) => r.observedAt && r.receivedAt === undefined),
  );
  await page.locator("#events-follow").check();
  await page.screenshot({
    path: path.join(output, "desktop-events.png"),
    fullPage: true,
  });
  await page.locator("#events-follow").uncheck();
  results.push(
    "Decoded history loads older pages, filters by source and exports explicitly synthetic records with truthful age metadata.",
  );
  await page.locator('[data-tab="pictures"]').click();
  await page.locator("#pictures-read").click();
  await page.waitForFunction(
    () =>
      document.querySelectorAll("[data-picture-slot]").length === 4 &&
      !document.querySelector('[data-picture-slot="1"]').disabled,
  );
  assert.equal(
    await page.locator('[data-picture-slot="0"]').isDisabled(),
    true,
  );
  await page.locator('[data-picture-slot="1"]').click();
  await page.locator("#picture-canvas").waitFor({ state: "visible" });
  const pictureDownload = page.waitForEvent("download");
  await page.locator("#picture-save").click();
  const picturePath = path.join(output, "synthetic-sstv.png");
  await (await pictureDownload).saveAs(picturePath);
  const png = await fs.readFile(picturePath);
  assert.equal(png.subarray(1, 4).toString(), "PNG");
  assert.equal(png.readUInt32BE(16), 320);
  await page.screenshot({
    path: path.join(output, "desktop-pictures.png"),
    fullPage: true,
  });
  results.push(
    "SSTV gallery shows four slots, refuses empty slots and downloads an original synthetic picture as PNG.",
  );
  await page.locator('[data-tab="audio"]').click();
  await page.locator("#audio-start").click();
  await page.waitForFunction(
    () =>
      document.querySelector("#audio-state").textContent === "listening" &&
      !document.querySelector("#audio-save").disabled,
  );
  assert.equal(await page.locator("#refresh").isDisabled(), true);
  assert.equal(await page.locator("#preflight").isDisabled(), true);
  assert.equal(await page.locator("#firmware-file").isDisabled(), true);
  assert.equal(await page.locator("#refresh-releases").isDisabled(), true);
  await page.screenshot({
    path: path.join(output, "desktop-audio.png"),
    fullPage: true,
  });
  await page.locator("#audio-stop").click();
  await page.waitForFunction(
    () =>
      document.querySelector("#audio-state").textContent === "idle" &&
      !document.querySelector("#refresh").disabled,
  );
  const audioDownload = page.waitForEvent("download");
  await page.locator("#audio-save").click();
  const audioPath = path.join(output, "synthetic-tone.wav");
  await (await audioDownload).saveAs(audioPath);
  const wav = await fs.readFile(audioPath);
  assert.equal(wav.subarray(0, 4).toString(), "RIFF");
  assert.equal(wav.readUInt32LE(24), 12000);
  assert(wav.length > 44);
  results.push(
    "Generated demo tone plays and exports 12 kHz WAV; command/update controls pause during audio and resume after Stop.",
  );
  await page.locator('[data-tab="control"]').click();
  await page.locator('[data-tool="home"]').click();
  await page.waitForFunction(
    () => !document.querySelector("#refresh").disabled,
  );
  await page.screenshot({
    path: path.join(output, "desktop-control.png"),
    fullPage: true,
  });
  await page.locator('[data-tab="survey"]').click();
  await page.locator("#dwell").fill("250");
  await page.waitForFunction(
    () =>
      !document.querySelector('#survey-form button[type="submit"]').disabled,
  );
  await page.locator('#survey-form button[type="submit"]').click();
  await page.waitForFunction(
    () => document.querySelector("#survey-state").textContent === "RUNNING",
  );
  assert.equal(await page.locator("#audio-start").isDisabled(), true);
  await page.waitForFunction(
    () =>
      Number(
        document.querySelector("#sample-count").textContent.replaceAll(",", ""),
      ) > 0,
  );
  const downloadPromise = page.waitForEvent("download");
  await page.locator("#export-jsonl").click();
  const download = await downloadPromise;
  const downloaded = path.join(output, "synthetic-observations.jsonl");
  await download.saveAs(downloaded);
  const records = (await fs.readFile(downloaded, "utf8"))
    .trim()
    .split("\n")
    .map(JSON.parse);
  assert(
    records.some(
      (r) =>
        r.kind === "snapshot" &&
        r.rows.length === 4 &&
        r.synthetic === true &&
        r.source === "demo",
    ),
  );
  await page.locator("#survey-stop").click();
  await page.waitForFunction(
    () => document.querySelector("#survey-state").textContent === "STOPPED",
  );
  assert.equal(await page.locator("#audio-start").isDisabled(), false);
  results.push(
    "Survey starts, produces bounded records, exports JSONL and stops.",
  );
  await page.screenshot({
    path: path.join(output, "desktop-survey.png"),
    fullPage: true,
  });
  await page.locator('[data-tab="firmware"]').click();
  assert.equal(await page.locator("#preflight").isDisabled(), true);
  assert.equal(await page.locator("#install").isDisabled(), true);
  assert.match(
    await page.locator("#releases").innerText(),
    /No firmware releases|catalog is not available/,
  );
  await page.locator("#firmware-file").setInputFiles({
    name: "invalid.ffw",
    mimeType: "application/octet-stream",
    buffer: Buffer.from("invalid package"),
  });
  await page.waitForFunction(
    () =>
      !document.querySelector("#notice").hidden &&
      document.querySelector("#notice").classList.contains("error"),
  );
  assert.equal(await page.locator("#install").isDisabled(), true);
  results.push(
    "Empty release catalog and malformed package never enable installation.",
  );
  serveRelease = true;
  await page.locator("#refresh-releases").click();
  await page.locator("[data-release-file]").waitFor({ state: "visible" });
  const responsePromise = page.waitForResponse(
    (response) => response.url() === new URL(releaseAsset.url, base).href,
  );
  await page.locator("[data-release-file]").click();
  const compressedResponse = await responsePromise;
  assert.equal(compressedResponse.headers()["content-encoding"], "gzip");
  assert.equal(
    Number(compressedResponse.headers()["content-length"]),
    compressedRelease.length,
  );
  await page.waitForFunction(
    () =>
      !document.querySelector("#firmware-summary").hidden ||
      (!document.querySelector("#notice").hidden &&
        document.querySelector("#notice").classList.contains("error")),
  );
  assert.equal(
    await page.locator("#firmware-summary").isVisible(),
    true,
    `Compressed release must validate: ${await page.locator("#notice").innerText()}`,
  );
  assert(
    (await page.locator("#firmware-summary").innerText()).includes(
      releaseAsset.sha256,
    ),
  );
  assert.equal(compressedDownloads, 1);
  assert.equal(await page.locator("#preflight").isDisabled(), true);
  assert.equal(await page.locator("#install").isDisabled(), true);
  results.push(
    "Same-origin gzip release with compressed Content-Length validates decoded bytes and SHA-256; installation stays gated.",
  );
  await page.waitForFunction(
    () => !document.querySelector("#firmware-file").disabled,
  );
  await page.locator("#firmware-file").setInputFiles({
    name: "synthetic.ffw",
    mimeType: "application/octet-stream",
    buffer: Buffer.from(syntheticFirmware()),
  });
  await page.waitForFunction(
    () => !document.querySelector("#firmware-summary").hidden,
  );
  await page.waitForFunction(
    () => !document.querySelector("#backup-file").disabled,
  );
  await page.locator("#backup-file").setInputFiles({
    name: "synthetic.fbin",
    mimeType: "application/octet-stream",
    buffer: Buffer.from(backupArchive()),
  });
  await page.waitForFunction(
    () => !document.querySelector("#backup-summary").hidden,
  );
  await page.waitForFunction(
    () => !document.querySelector("#same-radio").disabled,
  );
  await page.locator("#same-radio").check();
  await page.locator("#allow-unsigned").check();
  assert.equal(await page.locator("#preflight").isDisabled(), true);
  assert.equal(await page.locator("#install").isDisabled(), true);
  results.push(
    "Real browser validates synthetic firmware/backup ZIPs but demo cannot pass cable preflight.",
  );
  await page.locator('[data-tab="survey"]').click();
  await page.locator('#survey-form button[type="submit"]').click();
  await page.waitForFunction(
    () => document.querySelector("#survey-state").textContent === "RUNNING",
  );
  await page.waitForFunction(
    () => !document.querySelector("#disconnect").disabled,
  );
  await page.locator("#disconnect").click();
  await page.waitForFunction(
    () =>
      document.querySelector("#connection-label").textContent ===
      "Not connected",
  );
  assert.match(
    await page.locator("#activity").textContent(),
    /Browser-started survey stopped before disconnect/,
  );
  assert.equal(await page.locator("#refresh").isDisabled(), true);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('[data-tab="control"]').click();
  for (const name of [
    "control",
    "survey",
    "events",
    "pictures",
    "audio",
    "firmware",
  ]) {
    await page.locator(`[data-tab="${name}"]`).click();
    const dimensions = await page.evaluate(() => ({
      viewport: innerWidth,
      scroll: document.documentElement.scrollWidth,
    }));
    if (dimensions.scroll > dimensions.viewport + 1) {
      console.log(
        await page.evaluate(() =>
          [...document.querySelectorAll("body *")]
            .map((e) => ({
              tag: e.tagName,
              id: e.id,
              cls: e.className,
              right: e.getBoundingClientRect().right,
              width: e.getBoundingClientRect().width,
            }))
            .filter((e) => e.right > innerWidth + 1 && e.width)
            .slice(0, 20),
        ),
      );
    }
    await page.screenshot({
      path: path.join(output, `mobile-${name}.png`),
      fullPage: true,
    });
    assert(
      dimensions.scroll <= dimensions.viewport + 1,
      `${name}: ${JSON.stringify(dimensions)}`,
    );
  }
  await page.locator('[data-tab="control"]').click();
  await page.screenshot({
    path: path.join(output, "mobile.png"),
    fullPage: true,
  });
  results.push(
    "Disconnect disables controls; 390px layout has no horizontal overflow.",
  );
  await page.locator("#demo").click();
  await page.waitForFunction(
    () => !document.querySelector("#refresh").disabled,
  );
  assert.equal(await page.locator("#event-records .event-record").count(), 0);
  assert.equal(await page.locator("#picture-save").isDisabled(), true);
  assert.equal(await page.locator("#audio-save").isDisabled(), true);
  assert.equal(await page.locator("#events-follow").isChecked(), false);
  results.push(
    "A fresh connection clears previous decoder history, picture preview and audio recording.",
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(failed, []);
  assert.deepEqual(external, []);
  results.push(
    "No JavaScript errors, failed assets or external network requests.",
  );
  await fs.writeFile(
    path.join(output, "results.json"),
    JSON.stringify({ browser: await browser.version(), results }, null, 2) +
      "\n",
  );
  console.log(
    JSON.stringify({ browser: await browser.version(), results }, null, 2),
  );
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
