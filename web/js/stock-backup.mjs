// Console-compatible original-backup containers, without filesystem or radio access.
// Format: Ferrite Console v0.9.12 src/lib/install.svelte.ts (fbin/openFbin).
// Stock-state predicates: Ferrite 6dfee849f9b43fed4978e9ded2ab74854a9b57b1,
// crates/ferrite-store/src/{store,settings,records}.rs. Existing required notices
// and PolyForm Noncommercial terms accompany this repository in notices/.
import { bytes, crc32, sha256 } from "./zip.mjs";
import { parseBackup, backupRecord, iconsPlausible, ICONS_LEN } from "./firmware.mjs";

const MiB = 1024 * 1024;
const MAX_ARCHIVE = 12 * MiB;
const captures = new WeakMap();
const encoder = new TextEncoder();
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const equal = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
function insist(ok, message) {
  if (!ok) throw new Error(message);
}
function view(b) {
  return new DataView(b.buffer, b.byteOffset, b.byteLength);
}
function crc16(b) {
  let c = 0xffff;
  for (const value of b) {
    c ^= value << 8;
    for (let bit = 0; bit < 8; bit++)
      c = ((c << 1) ^ (c & 0x8000 ? 0x1021 : 0)) & 0xffff;
  }
  return c;
}
function settingsFound(spi, base, area) {
  const d = view(spi);
  for (let off = 0; off + 12 <= area; ) {
    const at = base + off;
    if (spi.subarray(at, at + 8).every((b) => b === 255)) break;
    const len = d.getUint16(at + 2, true);
    if (d.getUint16(at, true) !== 0x4153 || len > 1024 || off + 12 + len > area)
      break;
    if (d.getUint32(at + 8 + len, true) === crc32(spi.subarray(at + 2, at + 8 + len)))
      return true;
    off += 12 + len; // A torn CRC record is skipped, as in settings::read_copy.
  }
  return false;
}

// Refuses known Ferrite storage, including records whose layout header was lost.
// Passing means these pinned predicates found no Ferrite state; it does not prove
// the origin of arbitrary supplied bytes or that a backup belongs to a live radio.
export function validateStockSpi(input) {
  const spi = bytes(input);
  insist([2, 4, 8].some((n) => spi.length === n * MiB),
    "Original backup requires a whole 2, 4 or 8 MiB SPI image");
  const cal = spi.subarray(0xf000, 0x10000);
  insist(!cal.every((b) => b === 0) && !cal.every((b) => b === 255),
    "Original backup calibration sector is blank");
  insist(!((spi[0x300000] === 0x5a && spi[0x300001] === 0xa5) ||
    (spi[0x300000] === 0xa5 && spi[0x300001] === 0x5a)),
    "SPI contains a pending stock update; finish it under stock firmware first");
  const d = view(spi);
  for (let at = 0xe000; at < 0xf000; at += 16) {
    const record = spi.subarray(at, at + 16);
    if (record.every((b) => b === 255)) break;
    insist(!(d.getUint32(at, true) === 0x564d5246 &&
      d.getUint32(at + 12, true) === crc32(record.subarray(0, 12))),
      "SPI contains a Ferrite migration marker; use update or recovery");
  }
  for (const at of [0, 0x2c000]) {
    const body = spi.slice(at, at + 16);
    body.fill(255, 6, 10); // The calibration CRC does not participate in header CRC.
    insist(!(d.getUint32(at, true) === 0x54525246 &&
      d.getUint32(at + 16, true) === crc32(body)),
      "SPI contains a Ferrite layout header; use update or recovery");
  }
  for (const [base, area] of [[0x1000, 4096], [0x2000, 4096],
    [0x2d000, 3968], [0x2e000, 3968]])
    insist(!settingsFound(spi, base, area),
      "SPI contains Ferrite settings records; it is not an original stock backup");
  for (let at = 0x10000; at < 0x10000 + 63 * 64; at += 64) {
    const record = spi.subarray(at, at + 64);
    const zone = record[18] | (record[61] << 8);
    insist(!(d.getUint32(at, true) !== 0xffffffff && record[60] === 2 &&
      (zone < 512 || zone === 0xffff) &&
      crc16(record.subarray(0, 62)) === d.getUint16(at + 62, true)),
      "SPI contains Ferrite channel records; it is not an original stock backup");
  }
  return Object.freeze({ spiBytes: spi.length, calibrationCrc32: crc32(cal) });
}

// Fixed, stored entries keep the output bounded and avoid browser compression
// support differences. The existing independently written ZIP reader validates it.
function storedZip(entries) {
  const records = entries.map(([name, data]) => ({
    name: encoder.encode(name), data, crc: crc32(data),
  }));
  const localSize = records.reduce((n, r) => n + 30 + r.name.length + r.data.length, 0);
  const centralSize = records.reduce((n, r) => n + 46 + r.name.length, 0);
  const length = localSize + centralSize + 22;
  insist(length <= MAX_ARCHIVE, "Original backup archive exceeds 12 MiB");
  const output = new Uint8Array(length), d = view(output);
  let local = 0, central = localSize;
  for (const r of records) {
    d.setUint32(local, 0x04034b50, true);
    d.setUint16(local + 4, 20, true);
    d.setUint16(local + 12, 0x21, true); // Fixed DOS date: 1980-01-01.
    d.setUint32(local + 14, r.crc, true);
    d.setUint32(local + 18, r.data.length, true);
    d.setUint32(local + 22, r.data.length, true);
    d.setUint16(local + 26, r.name.length, true);
    output.set(r.name, local + 30);
    output.set(r.data, local + 30 + r.name.length);
    d.setUint32(central, 0x02014b50, true);
    d.setUint16(central + 4, 20, true);
    d.setUint16(central + 6, 20, true);
    d.setUint16(central + 14, 0x21, true);
    d.setUint32(central + 16, r.crc, true);
    d.setUint32(central + 20, r.data.length, true);
    d.setUint32(central + 24, r.data.length, true);
    d.setUint16(central + 28, r.name.length, true);
    d.setUint32(central + 42, local, true);
    output.set(r.name, central + 46);
    local += 30 + r.name.length + r.data.length;
    central += 46 + r.name.length;
  }
  d.setUint32(central, 0x06054b50, true);
  d.setUint16(central + 8, records.length, true);
  d.setUint16(central + 10, records.length, true);
  d.setUint32(central + 12, centralSize, true);
  d.setUint32(central + 16, localSize, true);
  return output;
}
function artifactHash(value, label) {
  insist(typeof value === "string" && /^[a-fA-F0-9]{64}$/.test(value),
    `${label} SHA-256 is required`);
  return value.toLowerCase();
}

// The caller must independently verify the reader/stock firmware and live capture.
// The two provenance hashes record those selections, without storing stock firmware.
// All caller buffers are copied synchronously before the first await.
export async function createStockBackup({
  spi, marker, icons, uid, readerSha256, stockFirmwareSha256,
} = {}) {
  const selectedSpi = bytes(spi);
  validateStockSpi(selectedSpi);
  const selectedMarker = bytes(marker), selectedIcons = bytes(icons);
  insist(selectedMarker.length === 16, "Original MCU marker must contain exactly 16 captured bytes");
  insist(selectedIcons.length === ICONS_LEN && iconsPlausible(selectedIcons),
    "Original stock menu icons are required and must be plausible");
  insist(typeof uid === "string", "Captured radio UID is required");
  const radioId = uid.replace(/[ -]/g, "").toUpperCase();
  insist(/^[0-9A-HJKMNP-TV-Z]{19}[0G]$/.test(radioId) && radioId !== "0".repeat(20),
    "A complete captured radio UID is required");
  const readerHash = artifactHash(readerSha256, "Reader");
  const stockHash = artifactHash(stockFirmwareSha256, "Stock firmware");
  const capturedSpi = selectedSpi.slice(), capturedMarker = selectedMarker.slice(),
    capturedIcons = selectedIcons.slice();
  const spiHash = await sha256(capturedSpi), iconsHash = await sha256(capturedIcons);
  const manifest = {
    format: "ferrite-backup", version: 1, radio_id: radioId,
    spi: { file: "spi.bin", bytes: capturedSpi.length, sha256: spiHash,
      crc32: crc32(capturedSpi).toString(16).padStart(8, "0") },
    marker: hex(capturedMarker),
    icons: { file: "icons.bin", bytes: capturedIcons.length, sha256: iconsHash },
    // Additive metadata: Console reads the standard fields and ignores this object.
    creator: { name: "RT950 Web", reader_sha256: readerHash, stock_firmware_sha256: stockHash },
  };
  const archive = storedZip([
    ["manifest.json", encoder.encode(JSON.stringify(manifest, null, 1) + "\n")],
    ["spi.bin", capturedSpi], ["icons.bin", capturedIcons],
  ]);
  const summary = await parseBackup(archive, "original.fbin");
  const captured = Object.freeze({ bytes: archive.slice(), summary });
  captures.set(captured, { archive, summary, stockFirmwareSha256: stockHash });
  return captured;
}

export function capturedStockFirmwareHash(captured) {
  const record = captures.get(captured);
  insist(record, "A backup created by this capture session is required");
  return record.stockFirmwareSha256;
}

// A download click or checkbox is not saved-file proof. Reopen the saved file,
// pass its full bytes here, and retain the returned validated summary. Filenames
// may change, but archive bytes (including marker, icons and provenance) may not.
export async function verifySavedStockBackup(input, captured) {
  const expected = captures.get(captured);
  insist(expected, "A backup created by this capture session is required");
  const selected = bytes(input);
  insist(selected.length <= MAX_ARCHIVE && selected.length === expected.archive.length,
    "Saved file does not match the complete captured backup");
  const saved = selected.slice();
  insist(await sha256(saved) === expected.summary.sha256,
    "Saved file does not match the complete captured backup SHA-256");
  const summary = await parseBackup(saved, "original.fbin");
  const actual = backupRecord(summary), original = backupRecord(expected.summary);
  insist(actual.uid === original.uid && equal(actual.spi, original.spi) &&
    equal(actual.marker, original.marker) && equal(actual.icons, original.icons),
    "Saved backup components do not match this capture");
  return summary;
}
