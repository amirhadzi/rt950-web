// Format and limits from pinned Ferrite tools/{ffw,btf,flash}.py. Never writes a radio.
import { bytes, readZip, crc32, sha256 } from "./zip.mjs";
export { crc32, sha256 };
const encoder = new TextEncoder(),
  decoder = new TextDecoder("utf-8", { fatal: true });
const firmwareRecords = new WeakMap(),
  backupRecords = new WeakMap();
export const APP_BASE = 0x08003000,
  APP_MAX = 0xfd000,
  BTF_MAX = APP_MAX + 1024;
export const ICONS_LEN = 24 * 58 * 58 * 2,
  MARKER_OFF = 0xed000;
export const RELEASE_KEY =
  "RWQbhRdY9EcsW+Has6GdiIJMPCVPZltho1Lv4lkOpBYls0fxgxZ6Tvai";
const MODEL_TAG = encoder.encode("RT-950      ");
const REGIONS = [
  [0x90000, 0xa0000],
  [0xb0000, 0xc0000],
  [0xc0000, 0xc8000],
  [0x210000, 0x240000],
  [0x240000, 0x280000],
  [0x280000, 0x2c0000],
];
const FORBIDDEN = [
  [0, 0x1000],
  [0xe000, 0x10000],
  [0x300000, 0x800000],
];
function insist(ok, message) {
  if (!ok) throw new Error(message);
}
function view(b) {
  return new DataView(b.buffer, b.byteOffset, b.byteLength);
}
function equal(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}
function freeze(o) {
  if (o && typeof o === "object") {
    for (const v of Object.values(o)) freeze(v);
    Object.freeze(o);
  }
  return o;
}
function json(b, label) {
  insist(b && b.length <= 65536, `${label}: missing or oversized`);
  let value;
  try {
    value = JSON.parse(decoder.decode(b));
  } catch {
    throw new Error(`${label}: invalid JSON`);
  }
  insist(
    value && typeof value === "object" && !Array.isArray(value),
    `${label}: expected an object`,
  );
  return value;
}
function includesBytes(b, needle) {
  outer: for (let i = 0; i <= b.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++)
      if (b[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}
export function spiTarget(address, size, maximum = size) {
  insist(
    [address, size, maximum].every(Number.isSafeInteger) &&
      address >= 0 &&
      size > 0 &&
      maximum >= size,
    "Invalid SPI address or size",
  );
  const end = address + maximum;
  insist(
    address % 4096 === 0 && maximum % 4096 === 0,
    "SPI range must align to erase sectors",
  );
  insist(
    !FORBIDDEN.some(([lo, hi]) => address < hi && end > lo),
    "SPI target overlaps protected radio data",
  );
  insist(
    REGIONS.some(([lo, hi]) => address >= lo && end <= hi),
    "SPI target is outside permitted layout 3 asset regions",
  );
  return end;
}
export function unpackBtf(input) {
  const selected = bytes(input);
  insist(
    selected.length >= 3072 &&
      selected.length <= BTF_MAX &&
      selected.length % 1024 === 0,
    "MCU BTF size is outside whole-block limits",
  );
  const b = selected.slice();
  const key = b.slice(1024, 1040),
    expanded = new Uint8Array(128);
  for (let r = 0; r < 8; r++)
    for (let i = 0; i < 16; i++) {
      const v = key[i];
      expanded[r * 16 + i] =
        r === 0
          ? v
          : i < 8
            ? ((v << r) | (v >>> (8 - r))) & 255
            : ((v >>> r) | (v << (8 - r))) & 255;
    }
  for (let i = 2048; i < b.length - 1024; i++) {
    const k = expanded[i % 128],
      p = b[i];
    if (![0, 255, k, k ^ 255].includes(p)) b[i] = p ^ k;
  }
  const image = new Uint8Array(b.length - 1024);
  image.set(b.subarray(0, 1024));
  image.set(b.subarray(2048), 1024);
  const d = view(image),
    sp = d.getUint32(0, true),
    reset = d.getUint32(4, true);
  insist(
    sp > 0x20000000 && sp <= 0x20018000 && sp % 8 === 0,
    "MCU stack vector is outside this radio’s 96 KiB RAM",
  );
  insist(
    reset & 1 &&
      (reset & ~1) >= APP_BASE &&
      (reset & ~1) < APP_BASE + image.length,
    "MCU reset vector is not a Thumb address inside the image",
  );
  for (const at of [0x3e0, 0x7e0])
    insist(
      equal(image.subarray(at, at + 12), MODEL_TAG),
      `MCU model tag is missing at 0x${at.toString(16)}`,
    );
  return image;
}

// BLAKE2b-512 (RFC 7693), used by minisign's ED prehash. BigInt arithmetic is
// bounded to the <=64 KiB manifest; Ed25519 verification uses native Web Crypto.
const IV = [
  "6a09e667f3bcc908",
  "bb67ae8584caa73b",
  "3c6ef372fe94f82b",
  "a54ff53a5f1d36f1",
  "510e527fade682d1",
  "9b05688c2b3e6c1f",
  "1f83d9abfb41bd6b",
  "5be0cd19137e2179",
].map((x) => BigInt(`0x${x}`));
const SIGMA = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
  [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
  [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
  [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
  [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
];
const MASK = (1n << 64n) - 1n;
export function blake2b512(input) {
  const b = bytes(input),
    h = [...IV];
  h[0] ^= 0x01010040n;
  const rotate = (x, n) => ((x >> n) | (x << (64n - n))) & MASK;
  for (let offset = 0; offset < Math.max(1, b.length); offset += 128) {
    const block = new Uint8Array(128);
    block.set(b.subarray(offset, offset + 128));
    const m = Array.from({ length: 16 }, (_, i) =>
      view(block).getBigUint64(i * 8, true),
    );
    const v = [...h, ...IV];
    v[12] ^= BigInt(Math.min(offset + 128, b.length));
    if (offset + 128 >= b.length) v[14] ^= MASK;
    const g = (a, c, d, e, x, y) => {
      v[a] = (v[a] + v[c] + x) & MASK;
      v[e] = rotate(v[e] ^ v[a], 32n);
      v[d] = (v[d] + v[e]) & MASK;
      v[c] = rotate(v[c] ^ v[d], 24n);
      v[a] = (v[a] + v[c] + y) & MASK;
      v[e] = rotate(v[e] ^ v[a], 16n);
      v[d] = (v[d] + v[e]) & MASK;
      v[c] = rotate(v[c] ^ v[d], 63n);
    };
    for (let r = 0; r < 12; r++) {
      const s = SIGMA[r % 10];
      g(0, 4, 8, 12, m[s[0]], m[s[1]]);
      g(1, 5, 9, 13, m[s[2]], m[s[3]]);
      g(2, 6, 10, 14, m[s[4]], m[s[5]]);
      g(3, 7, 11, 15, m[s[6]], m[s[7]]);
      g(0, 5, 10, 15, m[s[8]], m[s[9]]);
      g(1, 6, 11, 12, m[s[10]], m[s[11]]);
      g(2, 7, 8, 13, m[s[12]], m[s[13]]);
      g(3, 4, 9, 14, m[s[14]], m[s[15]]);
    }
    for (let i = 0; i < 8; i++) h[i] ^= v[i] ^ v[i + 8];
  }
  const out = new Uint8Array(64);
  h.forEach((v, i) => view(out).setBigUint64(i * 8, v, true));
  return out;
}
function base64(s) {
  insist(
    typeof s === "string" && /^[A-Za-z0-9+/]+={0,2}$/.test(s),
    "Invalid minisign base64",
  );
  try {
    return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  } catch {
    throw new Error("Invalid minisign base64");
  }
}
export async function verifyMinisign(
  manifestBytes,
  signatureBytes,
  publicKey = RELEASE_KEY,
) {
  insist(signatureBytes.length <= 4096, "Oversized minisign signature");
  const key = base64(publicKey),
    lines = decoder.decode(signatureBytes).trimEnd().split(/\r?\n/);
  insist(
    key.length === 42 && key[0] === 69 && key[1] === 100,
    "Invalid pinned release key",
  );
  insist(
    lines.length === 4 &&
      lines[0].startsWith("untrusted comment:") &&
      lines[2].startsWith("trusted comment: "),
    "Malformed minisign signature",
  );
  const sig = base64(lines[1]),
    global = base64(lines[3]);
  insist(
    sig.length === 74 &&
      global.length === 64 &&
      equal(sig.subarray(2, 10), key.subarray(2, 10)),
    "Signature is not from the pinned release key",
  );
  const algorithm = String.fromCharCode(...sig.subarray(0, 2));
  insist(
    algorithm === "ED" || algorithm === "Ed",
    "Unsupported signature algorithm",
  );
  let nativeKey;
  try {
    nativeKey = await crypto.subtle.importKey(
      "raw",
      key.subarray(10),
      { name: "Ed25519" },
      false,
      ["verify"],
    );
  } catch {
    throw new Error(
      "This browser cannot verify Ed25519 signatures; signed packages cannot be installed here",
    );
  }
  const body = algorithm === "ED" ? blake2b512(manifestBytes) : manifestBytes;
  insist(
    await crypto.subtle.verify("Ed25519", nativeKey, sig.subarray(10), body),
    "Manifest signature verification failed",
  );
  const comment = encoder.encode(lines[2].slice(17)),
    signedComment = new Uint8Array(64 + comment.length);
  signedComment.set(sig.subarray(10));
  signedComment.set(comment, 64);
  insist(
    await crypto.subtle.verify("Ed25519", nativeKey, global, signedComment),
    "Signature trusted comment verification failed",
  );
}
export async function parseFirmware(input) {
  const selected = bytes(input);
  insist(
    selected.length <= 4 * 1024 * 1024,
    "Firmware package exceeds size limit",
  );
  const original = selected.slice();
  const z = await readZip(original, {
    maxArchiveBytes: 4 * 1024 * 1024,
    maxTotalBytes: 4 * 1024 * 1024,
    maxEntryBytes: BTF_MAX,
  });
  insist(
    z.order[0] === "manifest.json" && z.methods.get("manifest.json") === 0,
    "Firmware manifest must be the first stored ZIP entry",
  );
  const raw = z.entries.get("manifest.json"),
    m = json(raw, "Firmware manifest");
  insist(
    m.format === "ferrite-update-1" && m.model === "RT-950" && m.layout === 3,
    "Unsupported firmware format, model or data layout",
  );
  insist(
    ["rx", "tx", "tx-144", "txbench", "bringup"].includes(m.kind),
    "Unknown firmware build kind",
  );
  insist(
    typeof m.build === "string" &&
      /^[!-~]{1,16}$/.test(m.build) &&
      typeof m.version === "string" &&
      m.version.length <= 64,
    "Invalid firmware build identity",
  );
  const signature = z.entries.get("manifest.minisig");
  if (signature) await verifyMinisign(raw, signature);
  insist(
    Array.isArray(m.files) && m.files.length >= 1 && m.files.length <= 24,
    "Invalid firmware file list",
  );
  const seen = new Set(["manifest.json", "manifest.minisig"]),
    parts = [],
    ranges = [];
  let btf, image;
  for (const f of m.files) {
    insist(
      f &&
        typeof f === "object" &&
        typeof f.file === "string" &&
        !seen.has(f.file),
      "Duplicate or invalid manifest file",
    );
    seen.add(f.file);
    const b = z.entries.get(f.file);
    insist(
      b &&
        Number.isSafeInteger(f.size) &&
        f.size === b.length &&
        /^[a-f0-9]{64}$/.test(f.sha256) &&
        (await sha256(b)) === f.sha256,
      `${f.file}: size or SHA-256 mismatch`,
    );
    if (f.target === "mcu") {
      insist(
        f.file === "firmware.btf" &&
          !btf &&
          Number.isSafeInteger(f.max) &&
          f.max >= b.length &&
          f.max <= BTF_MAX,
        "Invalid MCU manifest target",
      );
      btf = b;
      image = unpackBtf(b);
      insist(
        includesBytes(image, encoder.encode(m.build)),
        "MCU image does not contain the declared build ID",
      );
    } else if (f.target === "spi") {
      insist(/^spi\/[A-Za-z0-9._-]+$/.test(f.file), "Invalid SPI part name");
      const end = spiTarget(f.addr, b.length, f.max);
      insist(
        !ranges.some(([lo, hi]) => f.addr < hi && end > lo),
        "Overlapping SPI asset reservations",
      );
      ranges.push([f.addr, end]);
      const d = view(b);
      if (f.addr >= 0xc0000 && f.addr < 0xc8000) {
        insist(
          b.length >= 16 &&
            decoder.decode(b.subarray(0, 4)) === "FAIR" &&
            d.getUint16(4, true) === 1 &&
            d.getUint16(6, true) > 0 &&
            b.length === 16 + 29 * d.getUint16(6, true) &&
            crc32(b.subarray(16)) === d.getUint32(8, true),
          "Invalid airline-table header or CRC",
        );
      } else {
        insist(
          b.length >= 32 &&
            d.getUint16(4, true) === 1 &&
            decoder.decode(b.subarray(8, 24)).replace(/\0+$/, "") === m.build &&
            d.getUint32(24, true) + 32 === b.length &&
            crc32(b.subarray(32)) === d.getUint32(28, true),
          `${f.file}: asset build, header or CRC mismatch`,
        );
      }
      parts.push({
        name: f.file,
        address: f.addr,
        maximum: f.max,
        data: b,
        crc32: crc32(b),
      });
    } else throw new Error("Unknown firmware target");
  }
  insist(
    btf && z.order.every((name) => seen.has(name)),
    "Firmware is missing its MCU image or contains unlisted files",
  );
  const digest = await sha256(original);
  const summary = freeze({
    manifest: structuredClone(m),
    sha256: digest,
    byteLength: original.length,
    signed: !!signature,
    signature: signature
      ? "Verified pinned Ferrite release key"
      : "Unsigned community/developer package",
    mcuBytes: image.length,
    parts: parts.map((p) => ({
      name: p.name,
      address: p.address,
      byteLength: p.data.length,
      crc32: p.crc32,
    })),
  });
  firmwareRecords.set(summary, {
    manifest: structuredClone(m),
    btf,
    image,
    parts,
  });
  return summary;
}
export function iconsPlausible(b) {
  if (!b || b.length !== ICONS_LEN) return false;
  const d = view(b);
  let same = 0;
  for (let at = 2; at < b.length; at += 2)
    if (
      d.getUint16(at, true) !== 65535 &&
      d.getUint16(at, true) === d.getUint16(at - 2, true)
    )
      same++;
  return same * 20 > b.length / 2;
}
export async function parseBackup(input, name = "backup", companions = {}) {
  const selected = bytes(input);
  insist(selected.length <= 12 * 1024 * 1024, "Backup exceeds size limit");
  const original = selected.slice();
  if (companions.marker)
    insist(
      bytes(companions.marker).length === 16,
      "MCU marker companion must contain exactly 16 bytes",
    );
  if (companions.icons)
    insist(
      bytes(companions.icons).length === ICONS_LEN,
      "Saved menu icons have the wrong length",
    );
  let spi = original,
    marker = companions.marker ? bytes(companions.marker).slice() : null,
    icons = companions.icons ? bytes(companions.icons).slice() : null,
    uid = null,
    format = "raw",
    m;
  if (original[0] === 80 && original[1] === 75) {
    const z = await readZip(original);
    m = json(z.entries.get("manifest.json"), "Backup manifest");
    insist(
      m.format === "ferrite-backup" && m.version === 1,
      "Unsupported backup format",
    );
    spi = z.entries.get("spi.bin");
    insist(
      spi &&
        m.spi?.file === "spi.bin" &&
        m.spi.bytes === spi.length &&
        (await sha256(spi)) === m.spi.sha256,
      "Backup SPI size or SHA-256 mismatch",
    );
    if (m.spi.crc32 !== undefined) {
      insist(
        typeof m.spi.crc32 !== "string" ||
          /^(?:0x)?[a-fA-F0-9]{8}$/.test(m.spi.crc32),
        "Malformed backup CRC",
      );
      const expected =
        typeof m.spi.crc32 === "string"
          ? Number.parseInt(m.spi.crc32.replace(/^0x/, ""), 16)
          : m.spi.crc32;
      insist(expected === crc32(spi), "Backup SPI CRC mismatch");
    }
    if (m.marker) {
      insist(/^[a-fA-F0-9]{32}$/.test(m.marker), "Malformed backup MCU marker");
      const saved = Uint8Array.from(m.marker.match(/../g), (s) =>
        parseInt(s, 16),
      );
      insist(
        !marker || equal(marker, saved),
        "Companion marker disagrees with backup",
      );
      marker = saved;
    }
    const savedIcons = z.entries.get("icons.bin");
    if (savedIcons) {
      insist(
        m.icons?.file === "icons.bin" &&
          m.icons.bytes === savedIcons.length &&
          (await sha256(savedIcons)) === m.icons.sha256,
        "Backup icons size or SHA-256 mismatch",
      );
      insist(
        !icons || equal(icons, savedIcons),
        "Companion icons disagree with backup",
      );
      icons = savedIcons;
    } else insist(!m.icons, "Backup icons are missing");
    insist(
      z.order.every((n) =>
        ["manifest.json", "spi.bin", "icons.bin"].includes(n),
      ),
      "Backup contains unknown files",
    );
    if (m.radio_id) {
      insist(typeof m.radio_id === "string", "Invalid backup radio UID");
      uid = m.radio_id.replace(/[ -]/g, ""); // Console formats the 20 digits in groups of five.
      insist(
        /^[0-9A-HJKMNP-TV-Z]{19}[0G]$/.test(uid) && uid !== "0".repeat(20),
        "Invalid backup radio UID",
      );
    }
    format = "fbin";
  }
  insist(
    [2, 4, 8].some((mib) => spi.length === mib * 1024 * 1024),
    "Backup must contain a whole 2, 4 or 8 MiB SPI image",
  );
  const cal = spi.subarray(0xf000, 0x10000);
  insist(
    !cal.every((x) => x === 0) && !cal.every((x) => x === 255),
    "Backup calibration sector is blank",
  );
  insist(
    !(spi[0x300000] === 0x5a && spi[0x300001] === 0xa5) &&
      !(spi[0x300000] === 0xa5 && spi[0x300001] === 0x5a),
    "Backup contains a pending stock update; finish it under stock firmware and back up again",
  );
  if (marker)
    insist(
      marker.length === 16,
      "MCU marker companion must contain exactly 16 bytes",
    );
  if (icons)
    insist(
      iconsPlausible(icons),
      "Saved menu icons are not plausible stock tiles",
    );
  const warnings = [];
  const markerState = !marker
    ? null
    : marker.every((v) => v === 255)
      ? "blank"
      : marker.subarray(4).every((v) => v === 255) &&
          ["UV85", "58VU", "BJ90", "09JB"].includes(
            String.fromCharCode(...marker.subarray(0, 4)),
          )
        ? "stock"
        : "unrecognized";
  if (!uid)
    warnings.push(
      "Backup has no radio UID; same-handset ownership must be confirmed by the operator.",
    );
  if (!marker) warnings.push("Original MCU marker was not recorded.");
  if (markerState === "unrecognized")
    warnings.push(
      "Saved MCU marker is not a recognized stock marker; stock model-name restoration is not established.",
    );
  if (!icons) warnings.push("Original stock menu icons were not recorded.");
  const summary = freeze({
    name: String(name),
    format,
    byteLength: original.length,
    sha256: await sha256(original),
    spiBytes: spi.length,
    spiSha256: await sha256(spi),
    calibrationCrc32: crc32(cal),
    uid,
    markerPresent: !!marker,
    markerState,
    iconsPresent: !!icons,
    warnings,
  });
  backupRecords.set(summary, { spi, marker, icons, uid });
  return summary;
}
// Internal binary snapshots are copies: UI summaries cannot replace validated bytes.
export function firmwareRecord(value) {
  const r = firmwareRecords.get(value);
  insist(r, "Select and validate a firmware file first");
  return structuredClone(r);
}
export function backupRecord(value) {
  const r = backupRecords.get(value);
  insist(r, "A validated same-radio backup is required");
  return structuredClone(r);
}
