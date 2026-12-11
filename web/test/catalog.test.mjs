import test from "node:test";
import assert from "node:assert/strict";
import { validateCatalog, readFirmwareDownload, firmwareProfileLabel } from "../js/catalog.mjs";
const asset = {
  kind: "rx-game",
  name: "rt950-community-rx-game-unsigned.ffw",
  url: "firmware/v1/rt950-community-rx-game-unsigned.ffw",
  sha256: "a".repeat(64),
  bytes: 1234,
  buildId: "test",
};
const make = (a) => ({
  schema: 1,
  releases: [
    {
      tag: "v1",
      name: "Release",
      notesUrl: "https://github.com/example/radio/releases/tag/v1",
      prerelease: true,
      assets: [a],
    },
  ],
});
test("catalog works under a GitHub Pages repository prefix", () => {
  const r = validateCatalog(make(asset), "https://example.github.io/radio/");
  assert.equal(
    r[0].assets[0].url,
    "https://example.github.io/radio/" + asset.url,
  );
  assert.equal(r[0].prerelease, true);
});
test("catalog rejects cross-origin URLs, traversal, unverified or personal firmware", () => {
  for (const a of [
    { ...asset, url: "https://evil.example/file.ffw" },
    { ...asset, url: "firmware/../file.ffw" },
    { ...asset, url: "firmware/%2e%2e/file.ffw" },
    { ...asset, sha256: "" },
    { ...asset, name: "personal.ffw" },
    { ...asset, bytes: 1e10 },
  ])
    assert.throws(() =>
      validateCatalog(make(a), "https://example.github.io/radio/"),
    );
});
test("empty catalog is a real no-release state", () =>
  assert.deepEqual(
    validateCatalog({ schema: 1, releases: [] }, "https://example.github.io/"),
    [],
  ));

test("firmware counts decoded bytes rather than compressed HTTP Content-Length", async () => {
  const decoded = new Uint8Array(1234).fill(42);
  const response = new Response(decoded, {
    headers: { "content-encoding": "gzip", "content-length": "31" },
  });
  assert.deepEqual(await readFirmwareDownload(response, decoded.length), decoded);
});

test("firmware rejects truncated and oversized decoded downloads", async () => {
  await assert.rejects(readFirmwareDownload(new Response(new Uint8Array(3)), 4), /differs/);
  let canceled = false;
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(5)); },
    cancel() { canceled = true; },
  }));
  await assert.rejects(readFirmwareDownload(response, 4), /exceeds/);
  assert.equal(canceled, true);
  assert.equal(response.body.locked, false);
});

test("firmware download rejects HTTP errors and unbounded catalog sizes", async () => {
  await assert.rejects(readFirmwareDownload(new Response(null, { status: 404 }), 4), /404/);
  for (const size of [0, -1, NaN, 1.5, 8 * 1024 * 1024 + 1])
    await assert.rejects(readFirmwareDownload(new Response(), size), /Invalid/);
});


test("station-data profiles have explicit receive-only DV and experimental clock labels", () => {
  for (const kind of ["tx-digital-data-144", "tx-digital-data-dstar-144"]) {
    const name = `rt950-community-${kind}-unsigned.ffw`;
    const entry = { ...asset, kind, name, url: `firmware/v-next/${name}` };
    const result = validateCatalog(make(entry), "https://example.github.io/radio/");
    assert.equal(result[0].assets[0].kind, kind);
    assert.equal(result[0].prerelease, true);
    const label = firmwareProfileLabel(kind);
    assert.match(label, /C4FM receive data/);
    assert.match(label, /analogue TX/);
    assert.match(label, /no digital voice/);
    assert.match(label, /experimental 144 MHz clock/);
    assert.equal(label.includes("D-STAR"), kind.includes("dstar"));
    assert.throws(() => validateCatalog(make({ ...entry, name: "personal.ffw" }),
      "https://example.github.io/radio/"), /Invalid/);
  }
  assert.equal(firmwareProfileLabel("tx-bench"), "TX + bench diagnostics");
  assert.equal(firmwareProfileLabel("rx-game"), "Receive-only + test room");
  for (const kind of ["tx-digital-data-personal", "__proto__", "constructor"])
    assert.throws(() => firmwareProfileLabel(kind), /Unknown firmware profile/);
});
