import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createStockBackup, verifySavedStockBackup, validateStockSpi } from "../js/stock-backup.mjs";
import { readZip, crc32 } from "../js/zip.mjs";
import { parseBackup, backupRecord, ICONS_LEN } from "../js/firmware.mjs";
import { bootCrc16 } from "../js/flasher.mjs";
import { zip, spiBackup, UID } from "./firmware-fixtures.mjs";

const MiB = 1024 * 1024;
const encoder = new TextEncoder(), decoder = new TextDecoder();
const hash = (b) => createHash("sha256").update(b).digest("hex");
const view = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
function fixture(size = 2 * MiB) {
  const marker = new Uint8Array(16).fill(255);
  marker.set(encoder.encode("UV85"));
  return { spi: spiBackup(size), marker, icons: new Uint8Array(ICONS_LEN).fill(0x12),
    uid: UID, readerSha256: "a".repeat(64), stockFirmwareSha256: "b".repeat(64) };
}
async function alteredArchive(captured, change) {
  const z = await readZip(captured.bytes);
  const manifest = JSON.parse(decoder.decode(z.entries.get("manifest.json")));
  change(manifest, z.entries);
  z.entries.set("manifest.json", encoder.encode(JSON.stringify(manifest, null, 1) + "\n"));
  // Existing independent test ZIP writer rebuilds CRCs, so hash/proof checks must
  // detect an altered but internally well-formed archive, not just damaged ZIPs.
  return zip(z.order.map((name) => ({ name, data: z.entries.get(name) })));
}

test("deterministic stored fbin is independently readable with every original component", async () => {
  const input = fixture();
  const captured = await createStockBackup(input);
  const again = await createStockBackup(input);
  assert.deepEqual(captured.bytes, again.bytes);
  const z = await readZip(captured.bytes);
  assert.deepEqual(z.order, ["manifest.json", "spi.bin", "icons.bin"]);
  assert.deepEqual([...z.methods.values()], [0, 0, 0]);
  assert.deepEqual(z.entries.get("spi.bin"), input.spi);
  assert.deepEqual(z.entries.get("icons.bin"), input.icons);
  const m = JSON.parse(decoder.decode(z.entries.get("manifest.json")));
  assert.equal(m.format, "ferrite-backup");
  assert.equal(m.version, 1);
  assert.equal(m.radio_id, UID);
  assert.equal(m.marker, Buffer.from(input.marker).toString("hex"));
  assert.equal(m.spi.bytes, input.spi.length);
  assert.equal(m.spi.sha256, hash(input.spi));
  assert.equal(m.spi.crc32, crc32(input.spi).toString(16).padStart(8, "0"));
  assert.equal(m.icons.bytes, ICONS_LEN);
  assert.equal(m.icons.sha256, hash(input.icons));
  assert.deepEqual(m.creator, { name: "RT950 Web", reader_sha256: input.readerSha256,
    stock_firmware_sha256: input.stockFirmwareSha256 });
  assert.equal(m.saved, undefined);
  const saved = await verifySavedStockBackup(captured.bytes, captured);
  assert.equal(saved.sha256, hash(captured.bytes));
  assert.equal(saved.spiSha256, hash(input.spi));
  assert.equal(saved.uid, UID);
  assert.equal(saved.markerState, "stock");
  assert.equal(saved.iconsPresent, true);
  assert.deepEqual(backupRecord(saved).marker, input.marker);
});

test("capture copies Buffer inputs before awaiting and keeps private archive bytes", async () => {
  const input = fixture();
  for (const key of ["spi", "marker", "icons"]) input[key] = Buffer.from(input[key]);
  const expectedSpi = hash(input.spi), expectedIcons = hash(input.icons);
  const pending = createStockBackup(input);
  for (const key of ["spi", "marker", "icons"]) input[key].fill(0);
  const captured = await pending;
  const savedBytes = captured.bytes.slice();
  captured.bytes.fill(0); // Public download bytes cannot alter the sealed capture.
  const saved = await verifySavedStockBackup(savedBytes, captured);
  const components = backupRecord(saved);
  assert.equal(hash(components.spi), expectedSpi);
  assert.equal(hash(components.icons), expectedIcons);
  assert.equal(decoder.decode(components.marker.subarray(0, 4)), "UV85");
  components.spi.fill(0);
  assert.equal((await verifySavedStockBackup(savedBytes, captured)).spiSha256, expectedSpi);
  assert.throws(() => { captured.summary = {}; }, TypeError);
});

test("saved-file verification snapshots caller bytes before awaiting", async () => {
  const captured = await createStockBackup(fixture());
  const selected = Buffer.from(captured.bytes);
  const pending = verifySavedStockBackup(selected, captured);
  selected.fill(0);
  assert.equal((await pending).sha256, captured.summary.sha256);
});

test("forged or copied capture handles cannot authorise a saved file", async () => {
  const captured = await createStockBackup(fixture());
  for (const forged of [undefined, null, {}, { ...captured }, structuredClone(captured), captured.summary])
    await assert.rejects(verifySavedStockBackup(captured.bytes, forged), /capture session/);
});

test("full saved archive proof refuses changed marker icons SPI UID and provenance", async () => {
  const captured = await createStockBackup(fixture());
  const changes = [
    (m) => { m.marker = "424a3930" + "ff".repeat(12); },
    (m, entries) => {
      entries.get("icons.bin")[100] ^= 1;
      m.icons.sha256 = hash(entries.get("icons.bin"));
    },
    (m, entries) => {
      entries.get("spi.bin")[0x123456] ^= 1;
      m.spi.sha256 = hash(entries.get("spi.bin"));
      m.spi.crc32 = crc32(entries.get("spi.bin")).toString(16).padStart(8, "0");
    },
    (m) => { m.radio_id = "141061050R3GG28A1C60"; },
    (m) => { m.creator.reader_sha256 = "c".repeat(64); },
    (m) => { m.creator.stock_firmware_sha256 = "d".repeat(64); },
  ];
  for (const change of changes) {
    const altered = await alteredArchive(captured, change);
    await parseBackup(altered); // Valid backup, but not this capture's exact saved file.
    await assert.rejects(verifySavedStockBackup(altered, captured), /complete captured backup/);
  }
  const sameSpi = backupRecord(captured.summary).spi;
  await assert.rejects(verifySavedStockBackup(sameSpi, captured), /complete captured backup/);
  const z = await readZip(captured.bytes);
  const reordered = zip([...z.order].reverse().map((name) => ({ name, data: z.entries.get(name) })));
  await parseBackup(reordered);
  await assert.rejects(verifySavedStockBackup(reordered, captured), /complete captured backup/);
});

test("truncated corrupt and oversized saved files cannot prove persistence", async () => {
  const captured = await createStockBackup(fixture());
  const corrupted = captured.bytes.slice();
  corrupted[80] ^= 1;
  for (const selected of [captured.bytes.subarray(0, captured.bytes.length - 1),
    corrupted, new Uint8Array(12 * MiB + 1)])
    await assert.rejects(verifySavedStockBackup(selected, captured), /complete captured backup/);
});

test("original capture requires complete UID hashes marker and plausible icons", async () => {
  for (const uid of [undefined, null, "", "0".repeat(20), UID.slice(1), UID.slice(0, 19) + "1", "I" + UID.slice(1)])
    await assert.rejects(createStockBackup({ ...fixture(), uid }), /UID/);
  for (const key of ["readerSha256", "stockFirmwareSha256"])
    for (const value of [undefined, "", "g".repeat(64), "a".repeat(63)])
      await assert.rejects(createStockBackup({ ...fixture(), [key]: value }), /SHA-256/);
  for (const marker of [undefined, new Uint8Array(15), new Uint8Array(17)])
    await assert.rejects(createStockBackup({ ...fixture(), marker }), /binary|marker/);
  for (const icons of [undefined, new Uint8Array(ICONS_LEN - 1), new Uint8Array(ICONS_LEN).fill(255)])
    await assert.rejects(createStockBackup({ ...fixture(), icons }), /binary|icons/);
  const grouped = await createStockBackup({ ...fixture(), uid: UID.match(/.{5}/g).join("-").toLowerCase() });
  assert.equal(grouped.summary.uid, UID);
});

test("exact erased or unfamiliar observed marker bytes are preserved with parser warnings", async () => {
  for (const fill of [255, 0x37]) {
    const input = fixture();
    input.marker.fill(fill);
    const captured = await createStockBackup(input);
    const saved = await verifySavedStockBackup(captured.bytes, captured);
    assert.deepEqual(backupRecord(saved).marker, input.marker);
    assert.equal(saved.markerState, fill === 255 ? "blank" : "unrecognized");
    assert.equal(saved.warnings.length, fill === 255 ? 0 : 1);
  }
});

test("whole 2 4 and 8 MiB captures remain below the archive bound", async () => {
  for (const size of [2, 4, 8]) {
    const captured = await createStockBackup(fixture(size * MiB));
    assert.equal(captured.summary.spiBytes, size * MiB);
    assert(captured.bytes.length < 12 * MiB);
    assert.equal((await verifySavedStockBackup(captured.bytes, captured)).spiBytes, size * MiB);
  }
  for (const size of [0, 2 * MiB - 1, 3 * MiB, 8 * MiB + 1, 12 * MiB + 1])
    assert.throws(() => validateStockSpi(new Uint8Array(size)), /whole 2, 4 or 8/);
});

test("stock validation preserves blank-calibration and pending-update refusals", () => {
  for (const fill of [0, 255]) {
    const spi = spiBackup();
    spi.fill(fill, 0xf000, 0x10000);
    assert.throws(() => validateStockSpi(spi), /calibration/);
  }
  for (const word of [[0x5a, 0xa5], [0xa5, 0x5a]]) {
    const spi = spiBackup(4 * MiB);
    spi.set(word, 0x300000);
    assert.throws(() => validateStockSpi(spi), /pending stock update/);
  }
});

function header(spi, at, version = 3) {
  const d = view(spi);
  d.setUint32(at, 0x54525246, true);
  d.setUint16(at + 4, version, true);
  d.setUint32(at + 16, crc32(spi.subarray(at, at + 16)), true);
  spi.fill(0x27, at + 6, at + 10); // Live recorded calibration bytes are masked by firmware.
}
function migration(spi, at) {
  const d = view(spi);
  d.setUint32(at, 0x564d5246, true);
  d.setUint16(at + 4, 65535, true);
  d.setUint16(at + 6, 9, true);
  d.setUint32(at + 12, crc32(spi.subarray(at, at + 12)), true);
}
function settings(spi, at, len = 20, valid = true) {
  const d = view(spi);
  d.setUint16(at, 0x4153, true);
  d.setUint16(at + 2, len, true);
  d.setUint32(at + 4, 1, true);
  spi.fill(0x55, at + 8, at + 8 + len);
  d.setUint32(at + 8 + len, (crc32(spi.subarray(at + 2, at + 8 + len)) ^ (valid ? 0 : 1)) >>> 0, true);
  return 12 + len;
}
function channel(spi, at, zone = 0, version = 2) {
  const d = view(spi);
  d.setUint32(at, 14500000, true);
  spi[at + 18] = zone & 255;
  spi[at + 61] = zone >>> 8;
  spi[at + 60] = version;
  d.setUint16(at + 62, bootCrc16(spi.subarray(at, at + 62), 0xffff), true);
}

test("layout header refusal matches masked CRC at both old and current offsets", () => {
  for (const at of [0, 0x2c000]) for (const version of [2, 3, 65535]) {
    const spi = spiBackup();
    header(spi, at, version);
    assert.throws(() => validateStockSpi(spi), /layout header/);
    spi[at + 16] ^= 1;
    assert.doesNotThrow(() => validateStockSpi(spi));
  }
});

test("migration scan detects later active records but stops at the first erased slot", () => {
  const spi = spiBackup();
  spi.fill(0, 0xe000, 0xe010);
  migration(spi, 0xe010);
  assert.throws(() => validateStockSpi(spi), /migration marker/);
  spi.fill(255, 0xe000, 0xe010);
  assert.doesNotThrow(() => validateStockSpi(spi));
});

test("headerless Ferrite settings are refused in both layouts and after torn records", () => {
  for (const base of [0x1000, 0x2000, 0x2d000, 0x2e000]) {
    const spi = spiBackup();
    const next = settings(spi, base, 20, false);
    settings(spi, base + next);
    assert.throws(() => validateStockSpi(spi), /settings records/);
    spi[base] = 0; // Firmware stops at a malformed head instead of scanning arbitrary bytes.
    assert.doesNotThrow(() => validateStockSpi(spi));
  }
});

test("settings boundaries follow the pinned area and maximum-payload rules", () => {
  const spi = spiBackup();
  settings(spi, 0x1000, 1025);
  assert.doesNotThrow(() => validateStockSpi(spi));
  const old = spiBackup();
  let at = 0x2d000;
  for (let n = 0; n < 3; n++) at += settings(old, at, 1024, false);
  settings(old, at, 849); // Extends 1 byte beyond the old 3968-byte area.
  assert.doesNotThrow(() => validateStockSpi(old));
});

test("headerless channel refusal respects all 63 slots zone version and CRC", () => {
  for (const slot of [0, 62]) for (const zone of [0, 511, 65535]) {
    const spi = spiBackup();
    const at = 0x10000 + 64 * slot;
    channel(spi, at, zone);
    assert.throws(() => validateStockSpi(spi), /channel records/);
    spi[at + 62] ^= 1;
    assert.doesNotThrow(() => validateStockSpi(spi));
  }
  for (const [zone, version] of [[512, 2], [65534, 2], [0, 1]]) {
    const spi = spiBackup();
    channel(spi, 0x10000, zone, version);
    assert.doesNotThrow(() => validateStockSpi(spi));
  }
});

test("creation cannot label known Ferrite storage as an original capture", async () => {
  const input = fixture();
  header(input.spi, 0);
  await assert.rejects(createStockBackup(input), /layout header/);
});
